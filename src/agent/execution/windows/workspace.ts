import { type ChildProcess, fork } from "node:child_process";
import { dirname } from "node:path";
import type { Writable } from "node:stream";
import { finished } from "node:stream/promises";
import { fileURLToPath } from "node:url";

import type {
	IExecutionFailure, IRunningProcess, TBackendExit, TBackendStart, TOutputChannel,
} from "../types.js";
import type { IWindowsInvocation } from "./invocation.js";
import { withVerifiedWindowsPath } from "./paths.js";
import { assertWindowsWorkspaceOwner, WindowsWorkspaceJob } from "./workspaceNative.js";
import { type TWorkspaceStart, workspaceReplySchema } from "./workspaceProtocol.js";

type TOutput = (channel: TOutputChannel, bytes: Uint8Array) => void;
type TLaunchOutcome = IExecutionFailure | "started";

interface IDeferred<TValue> {
	/** 等待当前可靠的生命周期事件 */
	readonly promise: Promise<TValue>;
	/**
	 * 使 Promise 结算
	 * @param value 接收到的事件或状态
	 */
	resolve(value: TValue): void;
}

/** 创建由可信 IPC 或子进程事件结算的状态 */
function deferred<TValue>(): IDeferred<TValue> {
	let publish: ((value: TValue) => void) | undefined;
	/**
	 * 记录 Promise 的结算函数
	 * @param fulfill 真实生命周期事件到达后的结算回调
	 */
	function capture(fulfill: (value: TValue) => void): void {
		publish = fulfill;
	}

	const promise: Promise<TValue> = new Promise<TValue>(capture);
	/**
	 * 递交一个已经确认的结果
	 * @param value 原始事件值
	 */
	function resolve(value: TValue): void {
		publish?.(value);
	}

	return { promise, resolve };
}

/**
 * 将可信后端异常转为带原因的失败结果
 * @param error 原生 API 或 Node 子进程报告的异常
 */
function failed(error: unknown): IExecutionFailure {
	return { status: "spawn_failed", message: error instanceof Error ? error.message : "工作区进程启动失败。" };
}

/** 构造启动阶段的取消结果 */
function cancelled(): IExecutionFailure {
	return { status: "cancelled", message: "受限命令尚未交回时已取消。" };
}

/**
 * 重新读取异步操作期间可能变化的取消状态
 * @param signal 当前启动请求的生命周期
 */
function isAborted(signal: AbortSignal): boolean {
	return signal.aborted;
}

/** 写入失败通过具体操作的回调报告，忽略其套接字的重复 error 事件 */
function ignoreInputError(): void {}

class WorkspaceProcess implements IRunningProcess {
	readonly #child: ChildProcess;
	readonly #job: WindowsWorkspaceJob;
	readonly #startup: IDeferred<TLaunchOutcome> = deferred<TLaunchOutcome>();
	readonly #closed: IDeferred<undefined> = deferred<undefined>();
	#outcome: TBackendExit | undefined;
	#started: boolean = false;

	/** 等待真实进程树退出和输出排空 */
	public readonly exited: Promise<TBackendExit>;

	/**
	 * 订阅受限 Node helper 的生命周期和字节
	 * @param child 独立的可信 Node helper
	 * @param job 监督进程持有的外层 Job
	 * @param onOutput 输出目标（只接收标准流）
	 */
	public constructor(child: ChildProcess, job: WindowsWorkspaceJob, onOutput: TOutput) {
		this.#child = child;
		this.#job = job;
		/**
		 * 转发工作区子进程 stdout
		 * @param bytes 子进程输出块
		 */
		function output(bytes: Buffer): void {
			onOutput("stdout", bytes);
		}

		/**
		 * 转发工作区子进程 stderr
		 * @param bytes 子进程诊断块
		 */
		function diagnostic(bytes: Buffer): void {
			onOutput("stderr", bytes);
		}

		child.stdout?.on("data", output);
		child.stderr?.on("data", diagnostic);
		child.stdin?.on("error", ignoreInputError);
		child.on("message", this.receive.bind(this));
		child.on("error", this.childError.bind(this));
		child.once("close", this.childClosed.bind(this));
		this.exited = this.#closed.promise.then(this.finish.bind(this));
		// 启动失败也要回收 Job，此处监听只为避免回收失败在收到启动结果前未被消费
		void this.exited.catch(ignoreInputError);
	}

	/**
	 * 在外层 Job 已成功分配后告知 helper 启动目标
	 * @param invocation 上层选择的固定程序与参数
	 * @param signal 启动阶段的取消信号
	 */
	public async start(invocation: IWindowsInvocation, signal: AbortSignal): Promise<TBackendStart> {
		/** 取消时立即由监督方终止 Job，helper 无需处理 JS 回调 */
		const cancel: () => void = (): void => {
			this.#startup.resolve(cancelled());
			void this.stop().catch(ignoreInputError);
		};

		if (isAborted(signal)) {
			cancel();
			await this.exited;
			return cancelled();
		}

		signal.addEventListener("abort", cancel, { once: true });
		try {
			if (invocation.inputMode === "none") {
				// 为 DSH 保留可被继承的真实管道句柄，目标读取时得到 EOF
				this.#child.stdin?.end();
			}

			const config: TWorkspaceStart = {
				type: "start", workspaceRoot: invocation.workspaceRoot, cwd: invocation.cwd,
				program: invocation.program, args: [...invocation.args],
			};
			this.#child.send(config, this.sendCompleted.bind(this));
			const result: TLaunchOutcome = await this.#startup.promise;
			if (result !== "started") {
				await this.stop();
				return result;
			}

			if (isAborted(signal)) {
				await this.stop();
				return cancelled();
			}

			return { status: "started", process: this, shell: invocation.shell };
		} catch (error) {
			await this.stop();
			return isAborted(signal) ? cancelled() : failed(error);
		} finally {
			signal.removeEventListener("abort", cancel);
		}
	}

	/**
	 * 向工作区子进程的标准输入写入原始字符
	 * @param chars 本次需要写入的精确内容
	 * @param signal 开始写入前必须仍然有效
	 */
	public writeStdin(chars: string, signal: AbortSignal): Promise<void> {
		signal.throwIfAborted();
		const stdin: Writable | undefined = this.#child.stdin ?? undefined;
		if (stdin === undefined || stdin.writableEnded || stdin.destroyed) {
			return Promise.reject(new Error("受限进程标准输入已关闭。"));
		}

		const stream: Writable = stdin;
		/**
		 * 等到数据写入标准输入再结算
		 * @param resolve 写入完成
		 * @param reject 管道关闭或写入异常
		 */
		function write(resolve: () => void, reject: (reason: Error) => void): void {
			/**
			 * 将底层管道故障交回作业管理器
			 * @param error Node 写入回调的错误对象
			 */
			function wrote(error: unknown): void {
				if (error instanceof Error) {
					reject(error);
				} else {
					resolve();
				}
			}

			stream.write(chars, wrote);
		}

		return new Promise<void>(write);
	}

	/**
	 * 关闭标准输入的写端，使仍有读取需求的子进程收到 EOF
	 * @param signal 关闭操作的取消信号
	 */
	public async closeStdin(signal: AbortSignal): Promise<void> {
		signal.throwIfAborted();
		const stdin: Writable | undefined = this.#child.stdin ?? undefined;
		if (stdin === undefined || stdin.writableEnded || stdin.destroyed) {
			return;
		}

		const flush: Promise<void> = finished(stdin, { readable: false, cleanup: true, signal });
		stdin.end();
		await flush;
	}

	/** 回收可信 helper 和整个受限进程树并等待输出排空 */
	public async stop(): Promise<void> {
		this.#job.terminate();
		await this.exited;
	}

	/**
	 * 解码可信 Node IPC 消息，标准流内容从不参与启动判定
	 * @param raw 独立信道上接收到的消息
	 */
	private receive(raw: unknown): void {
		const parsed: ReturnType<typeof workspaceReplySchema.safeParse> = workspaceReplySchema.safeParse(raw);
		if (!parsed.success) {
			this.childError(new Error("收到无效的工作区 helper 消息。"));
			return;
		}

		const reply: typeof parsed.data = parsed.data;
		switch (reply.type) {
			case "started":
				this.#started = true;
				this.#startup.resolve("started");
				break;
			case "exited":
				this.#outcome = { status: "exited", exitCode: reply.exitCode };
				break;
			case "failed":
				this.#outcome = { status: reply.status, message: reply.message };
				this.#startup.resolve({ status: reply.status, message: reply.message });
				break;
		}
	}

	/**
	 * 启动消息因 IPC 关闭而失效时按启动失败处理
	 * @param error Node 发送回调提供的错误
	 */
	private sendCompleted(error: unknown): void {
		if (error instanceof Error) {
			this.childError(error);
		}
	}

	/**
	 * 记录可信 helper 的启动或通信故障
	 * @param error 底层 Node 子进程错误
	 */
	private childError(error: Error): void {
		const failure: IExecutionFailure = failed(error);
		this.#outcome = { status: "spawn_failed", message: failure.message };
		this.#startup.resolve(failure);
	}

	/** Node 已确认 helper 和管道均关闭，未启动时也交回失败 */
	private childClosed(): void {
		if (!this.#started) {
			this.#startup.resolve({ status: "spawn_failed", message: "工作区 helper 尚未确认启动即退出。" });
		}

		this.#closed.resolve(undefined);
	}

	/** 结束 Job 后再交回退出码，保留来自 IPC 的实际目标进程状态 */
	private async finish(): Promise<TBackendExit> {
		try {
			this.#job.terminate();
			await this.#job.waitUntilEmpty();
			return this.#outcome ?? { status: "spawn_failed", message: "工作区 helper 尚未确认结算即退出。" };
		} finally {
			this.#job.close();
		}
	}
}

/**
 * 在分配临时目录以前先验证根路径、所有者和卷
 * @param root 会话开始时固定的工作区根
 */
export async function validateWindowsWorkspace(root: string): Promise<void> {
	await withVerifiedWindowsPath(root, "directory", assertWindowsWorkspaceOwner);
}

/**
 * 用项目 Node 和 AclSandbox 启动受限程序
 * @param invocation 上层已解析并授权的程序、argv、环境和 cwd
 * @param onOutput 用于逐块排空 stdout 和 stderr
 * @param signal 启动阶段的取消信号
 */
export async function startWindowsWorkspace(
	invocation: IWindowsInvocation, onOutput: TOutput, signal: AbortSignal,
): Promise<TBackendStart> {
	if (isAborted(signal)) {
		return cancelled();
	}

	if (process.platform !== "win32" || process.arch !== "x64" || invocation.inputMode === "pty") {
		return { status: "unavailable", message: "工作区命令需要 Windows x64，且仅支持标准流。" };
	}

	const source: boolean = import.meta.url.endsWith(".ts");
	const filename: string = source ? "./workspaceHelper.ts" : "./workspaceHelper.js";
	const entry: string = fileURLToPath(new URL(filename, import.meta.url));
	let job: WindowsWorkspaceJob | undefined;
	try {
		job = new WindowsWorkspaceJob();
		const child: ChildProcess = fork(entry, {
			cwd: dirname(entry),
			execPath: process.execPath,
			execArgv: source ? ["--import", import.meta.resolve("tsx")] : [],
			env: { ...invocation.env },
			stdio: ["pipe", "pipe", "pipe", "ipc"],
			windowsHide: true,
		});
		const running: WorkspaceProcess = new WorkspaceProcess(child, job, onOutput);
		try {
			if (child.pid === undefined) {
				throw new Error("无法获取可信 helper PID。");
			}

			job.assign(child.pid);
		} catch (error) {
			// 分配失败时 helper 仍未收到任何启动参数，只需回收它自身
			child.kill();
			await running.exited;
			return failed(error);
		}

		return await running.start(invocation, signal);
	} catch (error) {
		job?.close();
		return isAborted(signal) ? cancelled() : failed(error);
	}
}
