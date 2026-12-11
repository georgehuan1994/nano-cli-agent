import { type ChildProcess, fork, spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer, type Server, type Socket } from "node:net";
import { dirname } from "node:path";
import type { Writable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";

import { isTerminalDimension } from "../terminalOutput.js";
import type { IExecutionFailure, IRunningProcess, TBackendExit, TBackendStart, TOutputChannel } from "../types.js";
import type { IWindowsInvocation } from "./invocation.js";

const LAUNCHER: string = fileURLToPath(new URL("../../../../dist/native/nano-windows-launcher.exe", import.meta.url));
const LAUNCHER_DIRECTORY: string = dirname(LAUNCHER);
const MAX_CONTROL_FRAME: number = 64 * 1024;
const MAX_REQUEST_CHARS: number = 256 * 1024;
const START_TIMEOUT_MS: number = 8_000;
const PTY_DRAIN_TIMEOUT_MS: number = 8_000;

/** 核对实际负责启动宿主 Job 和 ConPTY 的原生程序 */
export function windowsHostUnavailable(): string | undefined {
	return existsSync(LAUNCHER) ? undefined : "缺少 Windows x64 启动器，请先运行 pnpm build:windows。";
}

interface ICompletion<TValue> {
	/** 可由事件结算的状态 */
	promise: Promise<TValue>;
	/**
	 * 首次调用固定最终值
	 * @param value 实际观察到的值
	 */
	finish: (value: TValue) => void;
}

interface ITransport {
	/** 直接拥有 Job 的 native launcher PID */
	pid: Promise<number | undefined>;
	/** launcher 和输出通道都已经关闭 */
	closed: Promise<void>;
	/**
	 * 写入目标程序的标准输入
	 * @param chars 普通终端输入，不作为启动或取消请求
	 */
	write(chars: string): Promise<void>;
	/** 关闭管道 stdin */
	end(): Promise<void>;
	/** 仅 ConPTY 传输提供的界面级操作 */
	terminal?: ITerminalTransport;
	/** 启动协议无法完成时退出 transport */
	abortTransport(): void;
}

interface ITerminalTransport {
	/**
	 * 将实际用户输入或终端回应原样发给 ConPTY
	 * @param data 需要写入的字符或原始字节
	 */
	write(data: string | Uint8Array): Promise<void>;
	/**
	 * 调整 ConPTY 的网格尺寸
	 * @param columns 字符列数
	 * @param rows 字符行数
	 */
	resize(columns: number, rows: number): Promise<void>;
}

type TPtyRequest = {
	/** 键盘输入或终端自动回应 */
	type: "input";
	/** 交由 node-pty 直接写入的内容 */
	data: string | Buffer;
} | {
	/** 终端区域改变尺寸 */
	type: "resize";
	/** 新的字符列数 */
	columns: number;
	/** 新的字符行数 */
	rows: number;
};

type TStartStatus = { status: "started" } | IExecutionFailure;
type TOutputListener = (channel: TOutputChannel, bytes: Uint8Array) => void;

/** 创建一个可以由事件结算的单次状态 */
function completion<TValue>(): ICompletion<TValue> {
	let finish: ((value: TValue) => void) | undefined;
	/**
	 * 保存 Promise 的结算函数
	 * @param resolve 首次返回实际值
	 */
	function initialize(resolve: (value: TValue) => void): void {
		finish = resolve;
	}

	const promise: Promise<TValue> = new Promise<TValue>(initialize);
	/**
	 * 提交状态，后续重复通知由 Promise 忽略
	 * @param value 当前观察到的状态
	 */
	function settle(value: TValue): void {
		finish?.(value);
	}

	return { promise, finish: settle };
}

/**
 * 判断一条消息是否为可验证的记录
 * @param value 进程间传入的数据
 */
function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && Boolean(value) && !Array.isArray(value);
}

/** 进程关闭和最终协议消息负责记录 I/O 失败 */
function ignorePipeError(): void {}

/**
 * 发送标准输入并报告管道关闭或写入失败
 * @param stream 目标子进程的输入端
 * @param chars 原始 stdin 数据，省略时关闭输入
 */
function writePipe(stream: Writable | undefined, chars?: string): Promise<void> {
	/**
	 * 通过已建立的进程数据通道提交一次写入
	 * @param resolve 写入完成
	 * @param reject 写入失败
	 */
	function send(resolve: () => void, reject: (reason: Error) => void): void {
		if (stream === undefined || stream.destroyed || stream.writableEnded) {
			reject(new Error("宿主进程的标准输入已关闭。"));
			return;
		}

		/**
		 * 传回操作系统确认的写入结果
		 * @param error 通道错误
		 */
		function complete(error?: unknown): void {
			if (error instanceof Error) {
				reject(error);
			} else {
				resolve();
			}
		}

		if (chars === undefined) {
			stream.end(complete);
		} else {
			stream.write(chars, complete);
		}
	}

	return new Promise<void>(send);
}

/**
 * 创建仅带 stdin、stdout 和 stderr 的 native launcher
 * @param args 启动器使用的控制端点参数
 * @param invocation 已授权的启动配置
 * @param onOutput 向作业管理器交付两条独立输出
 * @param handshake 通过私有环境交给本次启动器的认证材料
 */
function pipeTransport(
	args: string[], invocation: IWindowsInvocation, onOutput: TOutputListener, handshake: string,
): ITransport {
	const child: ChildProcess = spawn(LAUNCHER, args, {
		cwd: LAUNCHER_DIRECTORY, env: { ...invocation.env, NANO_WINDOWS_LAUNCHER_HANDSHAKE: handshake },
		stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
	});
	const done: ICompletion<void> = completion();
	/** 确认 launcher 和标准流都已完成 */
	function closed(): void {
		done.finish();
	}

	/**
	 * 发送标准输入
	 * @param chars 交给命令的原始字符
	 */
	function write(chars: string): Promise<void> {
		return writePipe(child.stdin ?? undefined, chars);
	}

	/** 给管道输入发送 EOF */
	function end(): Promise<void> {
		return writePipe(child.stdin ?? undefined);
	}

	/** launcher 持有唯一的 Job 句柄，协议无法启动时终止它 */
	function abortTransport(): void {
		child.kill();
	}

	child.on("error", ignorePipeError);
	child.stdin?.on("error", ignorePipeError);
	child.once("close", closed);
	child.stdout?.on("data", onOutput.bind(undefined, "stdout"));
	child.stderr?.on("data", onOutput.bind(undefined, "stderr"));
	if (invocation.inputMode === "none") {
		child.stdin?.end();
	}

	return { pid: Promise.resolve(child.pid), closed: done.promise, write, end, abortTransport };
}

/**
 * 启用独立的 ConPTY 宿主，真实启动参数仍经主进程控制通道传递
 * @param args native launcher 的控制端点参数
 * @param invocation 已授权的启动配置
 * @param onOutput 接收 ConPTY 合流数据
 * @param handshake 通过私有环境交给本次启动器的认证材料
 */
function ptyTransport(
	args: string[], invocation: IWindowsInvocation, onOutput: TOutputListener, handshake: string,
): ITransport {
	const source: boolean = import.meta.url.endsWith(".ts");
	const entry: string = fileURLToPath(new URL(source ? "./ptyWorker.ts" : "./ptyWorker.js", import.meta.url));
	const execArgv: string[] = source
		? ["--import", pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href]
		: [];
	const child: ChildProcess = fork(entry, [LAUNCHER, ...args], {
		cwd: LAUNCHER_DIRECTORY, env: { ...invocation.env, NANO_WINDOWS_LAUNCHER_HANDSHAKE: handshake },
		execArgv, stdio: ["ignore", "ignore", "pipe", "ipc"], serialization: "advanced",
		windowsHide: true,
	});
	const pid: ICompletion<number | undefined> = completion();
	const done: ICompletion<void> = completion();
	/**
	 * 记录 native launcher 的 PID 和 PTY 输出
	 * @param value 独立终端宿主发送的 IPC 消息
	 */
	function receive(value: unknown): void {
		if (!isRecord(value)) {
			return;
		}

		if (value["type"] === "pid" && typeof value["pid"] === "number") {
			pid.finish(value["pid"]);
		} else if (value["type"] === "data" && typeof value["text"] === "string") {
			onOutput("terminal", Buffer.from(value["text"], "utf8"));
		}
	}

	/** 在收到已发送的末尾输出后确认 PTY 宿主退出 */
	function closed(): void {
		pid.finish(undefined);
		done.finish();
	}

	/**
	 * 使用独立 IPC 交付一次终端操作
	 * @param request 只由持有 ConPTY 的进程处理的请求
	 */
	function sendRequest(request: TPtyRequest): Promise<void> {
		/**
		 * 将写入请求交给持有 ConPTY 的进程
		 * @param resolve 请求开始处理
		 * @param reject 终端宿主已经退出
		 */
		function send(resolve: () => void, reject: (reason: Error) => void): void {
			/**
			 * 观察 IPC 传输结果
			 * @param error 传输失败原因
			 */
			function sent(error: unknown): void {
				if (error instanceof Error) {
					reject(error);
				} else {
					resolve();
				}
			}

			child.send(request, sent);
		}

		return new Promise<void>(send);
	}

	/**
	 * 向 PTY 写入字符或未经 UTF-8 转换的终端协议字节
	 * @param data 实际键盘输入或自动回应
	 */
	function write(data: string | Uint8Array): Promise<void> {
		return sendRequest({ type: "input", data: typeof data === "string" ? data : Buffer.from(data) });
	}

	/**
	 * 请求真实 ConPTY 调整尺寸
	 * @param columns 字符列数
	 * @param rows 字符行数
	 */
	function resize(columns: number, rows: number): Promise<void> {
		if (!isTerminalDimension(columns) || !isTerminalDimension(rows)) {
			return Promise.reject(new Error("终端的行列数必须是有效的正整数"));
		}

		return sendRequest({ type: "resize", columns, rows });
	}

	/** PTY 通过终端字符表达 EOF */
	function end(): Promise<void> {
		return Promise.reject(new Error("只有普通管道支持关闭标准输入。"));
	}

	/** 强制回收独立 PTY 宿主，native launcher 的控制通道仍由 supervisor 管理 */
	function abortTransport(): void {
		child.kill();
	}

	child.on("error", ignorePipeError);
	child.stderr?.on("data", onOutput.bind(undefined, "stderr"));
	child.on("message", receive);
	child.once("close", closed);
	return { pid: pid.promise, closed: done.promise, write, end, abortTransport, terminal: { write, resize } };
}

/**
 * 绑定带操作有效期的界面接口，普通主管道没有伪终端能力
 * @param terminal 进程实际使用的 ConPTY 传输
 */
function terminalControls(
	terminal: ITerminalTransport | undefined,
): Pick<IRunningProcess, "writeTerminal" | "resizeTerminal"> {
	if (terminal === undefined) {
		return {};
	}

	const transport: ITerminalTransport = terminal;
	/**
	 * 在发送到独立终端宿主之前确认输入连接仍然有效
	 * @param data 终端输入或自动回应
	 * @param signal 当前终端连接的有效期
	 */
	function writeTerminal(data: string | Uint8Array, signal: AbortSignal): Promise<void> {
		signal.throwIfAborted();
		return transport.write(data);
	}

	/**
	 * 在发送到独立终端宿主之前确认尺寸调整仍然有效
	 * @param columns 字符列数
	 * @param rows 字符行数
	 * @param signal 当前终端连接的有效期
	 */
	function resizeTerminal(columns: number, rows: number, signal: AbortSignal): Promise<void> {
		signal.throwIfAborted();
		return transport.resize(columns, rows);
	}

	return { writeTerminal, resizeTerminal };
}

class ControlProtocol {
	public readonly name: string = `nano-win-${randomBytes(16).toString("hex")}`;
	public readonly handshake: string = randomBytes(32).toString("hex");
	public readonly startup: ICompletion<TStartStatus> = completion();
	public readonly outcome: ICompletion<TBackendExit> = completion();
	private readonly server: Server;
	private readonly invocation: IWindowsInvocation;
	private readonly launcherPid: ICompletion<number | undefined> = completion();
	private socket: Socket | undefined;
	private input: string = "";
	private stage: "identify" | "authenticating" | "ready" | "running" | "finished" = "identify";
	private cancelled: boolean = false;

	/**
	 * 建立一次性控制端点，与目标可见的 stdin 完全分离
	 * @param invocation 已由会话策略授权的请求
	 */
	public constructor(invocation: IWindowsInvocation) {
		this.invocation = invocation;
		this.server = createServer(this.connect.bind(this));
	}

	/** 等待本地命名管道可以接受可信启动器 */
	public listen(): Promise<void> {
		const server: Server = this.server;
		const name: string = this.name;
		/**
		 * 在启动器产生前先监听，避免连接初始化的竞争
		 * @param resolve 本地端点已监听
		 * @param reject 监听失败
		 */
		function start(resolve: () => void, reject: (reason: Error) => void): void {
			/** 监听完成，后续错误由具体连接处理 */
			function ready(): void {
				server.removeListener("error", reject);
				server.on("error", ignorePipeError);
				resolve();
			}

			server.once("error", reject);
			server.listen(`\\\\.\\pipe\\${name}`, ready);
		}

		return new Promise<void>(start);
	}

	/**
	 * 提供预期的 native launcher 标识
	 * @param transport 启动了 native launcher 的进程通信对象
	 */
	public attach(transport: ITransport): void {
		void transport.pid.then(this.launcherPid.finish);
		void transport.closed.then(this.transportClosed.bind(this));
	}

	/** 通过独立控制通道使 Job 停止，输出流继续排空 */
	public stop(): void {
		if (this.cancelled || this.stage === "finished") {
			return;
		}

		this.cancelled = true;
		this.socket?.write("cancel\n");
	}

	/** 关闭本次调用持有的 IPC 资源 */
	public dispose(): void {
		this.server.close();
		this.socket?.destroy();
	}

	/**
	 * 仅接受一个 launcher 连接
	 * @param socket 连接到私有控制管道的本地客户端
	 */
	private connect(socket: Socket): void {
		if (this.socket !== undefined || this.cancelled) {
			socket.destroy();
			return;
		}

		this.socket = socket;
		this.server.close();
		socket.setEncoding("utf8");
		socket.on("data", this.receive.bind(this));
		socket.on("error", ignorePipeError);
		socket.once("close", this.disconnected.bind(this));
	}

	/**
	 * 只接受有界 JSON 行，避免控制通道被输出文本或超长消息影响
	 * @param chunk 控制通道待解析的文本
	 */
	private receive(chunk: string): void {
		this.input += chunk;
		let newline: number = this.input.indexOf("\n");
		while (newline !== -1 && newline <= MAX_CONTROL_FRAME) {
			const line: string = this.input.slice(0, newline);
			this.input = this.input.slice(newline + 1);
			let decoded: unknown;
			try {
				decoded = JSON.parse(line);
			} catch {
				this.failure("启动器返回了无效控制消息。");
				return;
			}

			if (!isRecord(decoded)) {
				this.failure("启动器返回了无效控制消息。");
				return;
			}

			this.readMessage(decoded);
			newline = this.input.indexOf("\n");
		}

		if (this.input.length > MAX_CONTROL_FRAME) {
			this.failure("启动器控制消息超过长度限制。");
		}
	}

	/**
	 * 解析 launcher 确认的启动、真实退出码和错误
	 * @param message 从私有通道收到的协议对象
	 */
	private readMessage(message: Record<string, unknown>): void {
		const status: unknown = message["status"];
		if (this.stage === "identify" && status === "connected" && typeof message["pid"] === "number") {
			const proof: unknown = message["handshake"];
			if (!this.verifyHandshake(proof)) {
				this.failure("本地控制端点未通过启动器身份验证。");
				this.socket?.destroy();
				return;
			}

			this.stage = "authenticating";
			void this.sendInvocation(message["pid"]);
		} else if (this.stage === "ready" && status === "started" && typeof message["pid"] === "number" &&
			!this.cancelled) {
			this.stage = "running";
			this.startup.finish({ status: "started" });
		} else if ((this.stage === "ready" || this.stage === "running") && status === "exited" &&
			typeof message["exitCode"] === "number") {
			if (this.stage === "ready") {
				this.startup.finish({ status: "cancelled", message: "宿主命令已在启动前取消。" });
			}

			this.stage = "finished";
			this.outcome.finish({ status: "exited", exitCode: message["exitCode"] });
		} else if ((this.stage === "ready" || this.stage === "running") && status === "error" &&
			typeof message["message"] === "string") {
			this.failure(message["message"], message["code"] === 5 && /^CreateProcessW/u.test(message["message"]));
		}
	}

	/**
	 * 校验该连接来自收到独立凭据的本次启动器
	 * @param proof 对端通过私有管道传回的认证材料
	 */
	private verifyHandshake(proof: unknown): boolean {
		return typeof proof === "string" && /^[a-f0-9]{64}$/u.test(proof) &&
			timingSafeEqual(Buffer.from(proof, "hex"), Buffer.from(this.handshake, "hex"));
	}

	/**
	 * 只有启动器身份符合本次进程时才发送授权参数
	 * @param pid 启动器从自身进程句柄取得的标识
	 */
	private async sendInvocation(pid: number): Promise<void> {
		const expected: number | undefined = await this.launcherPid.promise;
		if (this.cancelled || this.stage !== "authenticating") {
			return;
		}

		if (pid !== expected) {
			this.failure("本地控制端点返回了意外的启动器标识。");
			this.socket?.destroy();
			return;
		}

		const { program, args, cwd }: IWindowsInvocation = this.invocation;
		const request: string = JSON.stringify({ program, args, cwd });
		if (request.length > MAX_REQUEST_CHARS) {
			this.failure("Windows 启动请求超过控制通道长度限制。");
			this.socket?.destroy();
			return;
		}

		this.stage = "ready";
		this.socket?.write(`${request}\n`);
	}

	/** 管道断开后拒绝任何缺失的启动或退出确认 */
	private disconnected(): void {
		this.failure("宿主启动器控制通道已断开。");
	}

	/** launcher 进程退出时，允许最后一条独立的控制消息被读取 */
	private transportClosed(): void {
		if (this.socket === undefined) {
			this.failure("宿主启动器在建立控制通道前退出。");
		} else if (this.invocation.inputMode === "pty" && this.stage === "running") {
			// PTY 宿主可能异常退出，独立的 launcher 管道仍能请求回收 Job
			this.stop();
		}
	}

	/**
	 * 结算一次失败，维持权限拒绝与普通原生故障的区别
	 * @param message 平台提供的可定位说明
	 * @param denied 系统在启动执行文件时明确拒绝访问
	 */
	private failure(message: string, denied: boolean = false): void {
		if (this.stage === "finished") {
			return;
		}

		this.stage = "finished";
		const result: TBackendExit = { status: denied ? "denied" : "spawn_failed", message };
		this.startup.finish(result);
		this.outcome.finish(result);
	}
}

/**
 * 启动并等待真实 Win32 Job 的准备结果
 * @param invocation 已授权并经过路径校验的宿主调用
 * @param onOutput 向所属作业交付标准流或 ConPTY 合流
 * @param signal 仅用于取消尚未交回的启动
 */
export async function startWindowsHost(
	invocation: IWindowsInvocation, onOutput: TOutputListener, signal: AbortSignal,
): Promise<TBackendStart> {
	const unavailable: string | undefined = windowsHostUnavailable();
	if (unavailable !== undefined) {
		return { status: "unavailable", message: unavailable };
	}

	const control: ControlProtocol = new ControlProtocol(invocation);
	const early: ICompletion<IExecutionFailure> = completion();
	/** 在任何等待阶段收到取消时阻止新宿主启动 */
	function cancel(): void {
		early.finish({ status: "cancelled", message: "已取消宿主启动。" });
		control.stop();
	}

	/** 避免启动器协议不可用时无限等待 */
	function timeout(): void {
		early.finish({ status: "spawn_failed", message: "未收到 Windows 启动器的启动确认。" });
		control.stop();
	}

	const timer: NodeJS.Timeout = setTimeout(timeout, START_TIMEOUT_MS);
	signal.addEventListener("abort", cancel, { once: true });
	let transport: ITransport | undefined;
	let handedOff: boolean = false;
	try {
		signal.throwIfAborted();
		await control.listen();
		signal.throwIfAborted();
		const args: string[] = [String(process.pid), control.name, invocation.inputMode];
		transport = invocation.inputMode === "pty"
			? ptyTransport(args, invocation, onOutput, control.handshake)
			: pipeTransport(args, invocation, onOutput, control.handshake);
		control.attach(transport);
		const status: TStartStatus = await Promise.race([control.startup.promise, early.promise]);
		if (status.status !== "started") {
			return status;
		}

		const connectedTransport: ITransport = transport;
		/** 等待已验证的 Job 结果，并在最后输出交付后清理协议 */
		async function awaitExit(): Promise<TBackendExit> {
			/** Job 已确认退出时，回收仍占用句柄的独立 PTY 宿主 */
			function finishPtyDrain(): void {
				connectedTransport.abortTransport();
			}

			try {
				const result: TBackendExit = await control.outcome.promise;
				const drainTimer: NodeJS.Timeout | undefined = invocation.inputMode === "pty"
					? setTimeout(finishPtyDrain, PTY_DRAIN_TIMEOUT_MS)
					: undefined;
				try {
					await connectedTransport.closed;
				} finally {
					clearTimeout(drainTimer);
				}

				return result;
			} finally {
				control.dispose();
			}
		}

		const exited: Promise<TBackendExit> = awaitExit();
		/**
		 * 向运行中的目标写入普通终端输入
		 * @param chars 不参与控制协议的输入字符
		 * @param current 写入许可的生命周期
		 */
		function writeStdin(chars: string, current: AbortSignal): Promise<void> {
			current.throwIfAborted();
			return connectedTransport.write(chars);
		}

		/**
		 * 为普通输入管道发送 EOF
		 * @param current 写入许可的生命周期
		 */
		function closeStdin(current: AbortSignal): Promise<void> {
			current.throwIfAborted();
			return connectedTransport.end();
		}

		/** 请求 native launcher 终止 Job 并确认树与输出结束 */
		async function stop(): Promise<void> {
			control.stop();
			await exited;
		}

		handedOff = true;
		return {
			status: "started", shell: invocation.shell,
			process: { exited, writeStdin, closeStdin, stop, ...terminalControls(connectedTransport.terminal) },
		};
	} catch (error) {
		return signal.aborted ? { status: "cancelled", message: "已取消宿主启动。" } : {
			status: "spawn_failed", message: error instanceof Error ? error.message : "无法启动 Windows 宿主。",
		};
	} finally {
		clearTimeout(timer);
		signal.removeEventListener("abort", cancel);
		if (!handedOff) {
			control.stop();
			control.dispose();
			transport?.abortTransport();
			await transport?.closed;
		}
	}
}
