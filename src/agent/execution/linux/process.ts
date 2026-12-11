import { type ChildProcess, spawn, spawnSync, type SpawnSyncReturns } from "node:child_process";
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";

import { localChildEnvironment } from "../../localEnvironment.js";
import type {
	IExecutionFailure, ILaunchRequest, IRunningProcess, TBackendExit, TBackendStart, TOutputChannel,
} from "../types.js";
import { containsLinuxPath } from "./paths.js";

const sourceMode: boolean = import.meta.url.endsWith(".ts");
const relativeLauncher: string = sourceMode ? "../../../../dist/native/nano-linux-launcher"
	: "../../../native/nano-linux-launcher";
const launcher: string = fileURLToPath(new URL(relativeLauncher, import.meta.url));
const environmentKeys: readonly string[] = [
	"HOME", "USER", "LOGNAME", "LANG", "LANGUAGE", "LC_ALL", "LC_CTYPE", "LC_MESSAGES", "TERM", "COLORTERM", "TZ",
];
const maxStartupMs: number = 5_000;

export type TLinuxOutput = (channel: TOutputChannel, bytes: Uint8Array) => void;

/** 核验可信启动器和 Bubblewrap 运行环境 */
export function linuxExecutionUnavailable(): string | undefined {
	try {
		accessSync(launcher, constants.X_OK);
		const bwrap: ReturnType<typeof statSync> = statSync("/usr/bin/bwrap");
		if (bwrap.uid !== 0 || (bwrap.mode & 0o6022) !== 0) {
			return "需要系统安装的非 setuid Bubblewrap。";
		}
	} catch {
		return "Linux 本地执行需要随包监督器和系统安装的 Bubblewrap 0.12 或更新版本。";
	}

	const version: SpawnSyncReturns<string> = spawnSync("/usr/bin/bwrap", ["--version"], {
		env: { PATH: "/usr/bin:/bin" }, encoding: "utf8", timeout: maxStartupMs,
	});
	const components: RegExpMatchArray["groups"] = version.output[1]?.match(
		/bubblewrap (?<major>\d+)\.(?<minor>\d+)\./u,
	)?.groups;
	if (version.status !== 0 || components === undefined ||
		(components["major"] === "0" && Number(components["minor"]) < 12)) {
		return "Linux 本地执行需要 Bubblewrap 0.12 或更新版本。";
	}

	// 探针无写入，仅核验用户与 PID namespace 可以建立
	const probe: SpawnSyncReturns<string> = spawnSync("/usr/bin/bwrap", [
		"--unshare-user", "--unshare-pid", "--die-with-parent", "--disable-userns", "--cap-drop", "ALL",
		"--ro-bind", "/", "/", "--proc", "/proc", "--", "/usr/bin/true",
	], {
		env: { PATH: "/usr/bin:/bin" }, cwd: "/", encoding: "utf8", timeout: maxStartupMs,
	});

	if (probe.status !== 0) {
		const diagnostic: string = probe.error?.message ?? (probe.output[2] ?? "").trim();
		const detail: string = stripVTControlCharacters(diagnostic).slice(0, 1_024);
		return `Linux 本地执行需要可用的非特权用户命名空间。${detail === "" ? "" : ` ${detail}`}`;
	}

	return undefined;
}

/**
 * 为子进程保留工具可用的最小环境和真实 PATH
 * @param root 当前工作区，用于排除其中的可执行入口
 */
export function linuxChildEnvironment(root: string): Record<string, string> {
	const source: NodeJS.ProcessEnv = localChildEnvironment();
	const environment: Record<string, string> = {};
	for (const key of environmentKeys) {
		const value: string | undefined = source[key];
		if (value !== undefined) {
			environment[key] = value;
		}
	}

	const path: Set<string> = new Set([dirname(realpathSync(process.execPath)), "/usr/bin", "/bin"]);
	for (const directory of (source["PATH"] ?? "").split(":")) {
		if (!isAbsolute(directory)) {
			continue;
		}

		try {
			const actual: string = realpathSync(directory);
			if (!containsLinuxPath(root, actual) && statSync(actual).isDirectory()) {
				path.add(actual);
			}
		} catch {
			// 忽略已失效的 PATH 条目
		}
	}

	environment["PATH"] = [...path].join(":");
	environment["TMPDIR"] = "/tmp";
	return environment;
}

/**
 * 查找可信 PATH 中的 Python 可执行文件
 * @param root 固定工作区
 * @param path 已筛选的搜索路径
 */
export function findLinuxPython(root: string, path: string): string | undefined {
	for (const directory of path.split(":")) {
		try {
			const candidate: string = realpathSync(join(directory, "python3"));
			accessSync(candidate, constants.X_OK);
			if (!containsLinuxPath(root, candidate) && statSync(candidate).isFile()) {
				return candidate;
			}
		} catch {
			// 继续查询剩余目录
		}
	}

	return undefined;
}

/**
 * 拒绝将受信任程序、配置或 Linux 系统挂载变为可写的工作区
 * @param workspaceRoot 已解析的工作区根
 */
export function verifyLinuxExecutionWorkspace(workspaceRoot: string): IExecutionFailure | undefined {
	const config: string = resolve(process.env["DOTENV_CONFIG_PATH"] ?? ".env");
	const privateFiles: string[] = [realpathSync(launcher), realpathSync(process.execPath)];
	if (process.env["DOTENV_CONFIG_PATH"] !== undefined) {
		try {
			privateFiles.push(realpathSync(config));
		} catch {
			// 未创建的配置文件不影响隔离启动
		}
	}

	for (const file of privateFiles) {
		if (containsLinuxPath(workspaceRoot, file)) {
			return { status: "unavailable", message: "工作区需要位于 Nano 和 Node 的运行文件与显式配置之外。" };
		}
	}

	for (const path of ["/proc", "/sys", "/dev", "/run"]) {
		if (containsLinuxPath(workspaceRoot, path) || containsLinuxPath(path, workspaceRoot)) {
			return { status: "unavailable", message: "该工作区包含 Linux 系统挂载或位于其下。" };
		}
	}

	return undefined;
}

/**
 * 向仍可写的子进程描述符发送字节
 * @param stream 监督器管道
 * @param bytes 要发送的原始字节
 * @param signal 此次输入的有效期
 */
function send(stream: Writable, bytes: string | Uint8Array, signal: AbortSignal): Promise<void> {
	signal.throwIfAborted();
	if (!stream.writable) {
		return Promise.reject(new Error("Linux 作业输入已关闭。"));
	}

	/**
	 * 等待本次排队写入完成
	 * @param complete 管道已接收数据
	 * @param reject 管道写入失败
	 */
	function write(complete: () => void, reject: (error: Error) => void): void {
		/**
		 * 报告写入结果
		 * @param error 管道错误
		 */
		// Node Writable 回调成功时可能传入 null
		// eslint-disable-next-line no-restricted-syntax
		function written(error?: Error | null): void {
			if (error instanceof Error) {
				reject(error);
			} else if (signal.aborted) {
				reject(new Error("Linux 作业输入已取消。"));
			} else {
				complete();
			}
		}

		stream.write(bytes, written);
	}

	return new Promise<void>(write);
}

/**
 * 启动 Linux 作业，专用描述符确认目标进程已 exec
 * @param request 经过授权和 cwd 解析的启动请求
 * @param program 绝对程序路径
 * @param args 直接传给程序的参数
 * @param env 筛选过的子进程环境
 * @param onOutput 作业输出的接收者
 * @param signal 启动期取消信号
 * @param shell 用于结果显示的 shell 方言
 */
export async function startLinuxProcess(
	request: ILaunchRequest, program: string, args: readonly string[], env: Record<string, string>,
	onOutput: TLinuxOutput, signal: AbortSignal, shell?: string,
): Promise<TBackendStart> {
	signal.throwIfAborted();
	if (request.scope === "workspace") {
		const failure: IExecutionFailure | undefined = verifyLinuxExecutionWorkspace(request.workspaceRoot);
		if (failure !== undefined) {
			return failure;
		}
	}

	const terminal: boolean = request.inputMode === "pty";
	const child: ChildProcess = spawn(launcher, [
		"run", String(process.pid), request.scope, request.inputMode, request.workspaceRoot, request.cwd,
		launcher, program, ...args,
	], { cwd: "/", env, stdio: [request.inputMode === "none" ? "ignore" : "pipe", "pipe", "pipe", "pipe", "pipe"] });
	const input: Writable | undefined = child.stdin ?? undefined;
	const startup: Readable = child.stdio[3] as Readable;
	const control: Writable = child.stdio[4] as Writable;
	let acknowledgement: string = "";
	let diagnostics: string = "";
	let problem: string | undefined;
	let started: boolean = false;

	/** 作业回收可能与管道关闭并发 */
	function ignorePipeError(): void {}

	/**
	 * 收集独立启动确认
	 * @param bytes 可信启动器返回的状态
	 */
	function receiveStartup(bytes: Buffer): void {
		acknowledgement = (acknowledgement + bytes.toString("ascii")).slice(0, 2);
	}

	/**
	 * 传递 stdout 或 PTY 合流
	 * @param bytes 子进程输出
	 */
	function receiveOutput(bytes: Buffer): void {
		if (terminal && !started && diagnostics.length < 2_048) {
			diagnostics += bytes.toString("utf8").slice(0, 2_048 - diagnostics.length);
		}

		onOutput(terminal ? "terminal" : "stdout", bytes);
	}

	/**
	 * 保留初始化失败原因及独立 stderr
	 * @param bytes 启动器或子进程诊断
	 */
	function receiveError(bytes: Buffer): void {
		if (!started && diagnostics.length < 2_048) {
			diagnostics += bytes.toString("utf8").slice(0, 2_048 - diagnostics.length);
		}

		onOutput("stderr", bytes);
	}

	/**
	 * 记录启动失败，等待 close 回收所有管道
	 * @param error 进程错误
	 */
	function receiveProblem(error: Error): void {
		problem = error.message;
	}

	input?.on("error", ignorePipeError);
	control.on("error", ignorePipeError);
	startup.on("error", receiveProblem);
	startup.on("data", receiveStartup);
	child.stdout?.on("data", receiveOutput);
	child.stderr?.on("data", receiveError);
	child.on("error", receiveProblem);

	/**
	 * 关闭控制管道，让监督器终止进程树
	 */
	function cancel(): void {
		if (control.writable) {
			control.end();
		}
	}

	/**
	 * 进程启动失败时同时等待诊断和清理
	 * @param complete 确认两路输出已经排空
	 */
	function waitForExit(complete: (value: TBackendExit) => void): void {
		/**
		 * 关闭后读取实际退出码
		 * @param code 保留目标实际退出状态
		 */
		function closed(code: ChildProcess["exitCode"]): void {
			startup.destroy();
			control.destroy();
			complete(problem !== undefined || typeof code !== "number"
				? { status: "spawn_failed", message: problem ?? "Linux 监督器异常退出。" }
				: { status: "exited", exitCode: code });
		}

		child.once("close", closed);
	}

	const exited: Promise<TBackendExit> = new Promise<TBackendExit>(waitForExit);

	/**
	 * 确认 exec 时内核已关闭专用 fd
	 * @param complete 最终启动确认
	 */
	function waitForStartup(complete: () => void): void {
		startup.once("end", complete);
		startup.once("error", complete);
		startup.once("close", complete);
	}

	const deadline: AbortSignal = AbortSignal.timeout(maxStartupMs);
	signal.addEventListener("abort", cancel, { once: true });
	deadline.addEventListener("abort", cancel, { once: true });
	try {
		await new Promise<void>(waitForStartup);
		if (acknowledgement !== "S" || signal.aborted || deadline.aborted || problem !== undefined) {
			cancel();
			await exited;
			const detail: string = stripVTControlCharacters(problem ?? diagnostics).trim();
			return {
				status: signal.aborted ? "cancelled" : acknowledgement === "SE" || problem !== undefined
					? "spawn_failed" : "unavailable",
				scope: request.scope, cwd: request.cwd, shell,
				message: detail === "" ? "Linux 作业未能启动。" : detail,
			};
		}

		started = true;
	} finally {
		deadline.removeEventListener("abort", cancel);
		signal.removeEventListener("abort", cancel);
	}

	/**
	 * 发送真实管道输入或 PTY 字节
	 * @param bytes 输入内容
	 * @param inputSignal 输入的有效期
	 */
	function writeInput(bytes: string | Uint8Array, inputSignal: AbortSignal): Promise<void> {
		return input === undefined ? Promise.reject(new Error("作业没有打开的标准输入。")) : send(input, bytes, inputSignal);
	}

	/**
	 * 关闭管道输入以发送 EOF
	 * @param inputSignal 输入的有效期
	 */
	function closeStdin(inputSignal: AbortSignal): Promise<void> {
		inputSignal.throwIfAborted();
		if (terminal || input === undefined) {
			return Promise.reject(new Error("只有管道输入可以发送 EOF。"));
		}

		input.end();
		return Promise.resolve();
	}

	/**
	 * 通过控制描述符转发 PTY 尺寸
	 * @param columns 字符列数
	 * @param rows 字符行数
	 * @param inputSignal 终端连接的有效期
	 */
	function resizeTerminal(columns: number, rows: number, inputSignal: AbortSignal): Promise<void> {
		const size: Buffer = Buffer.alloc(4);
		size.writeUInt16LE(columns);
		size.writeUInt16LE(rows, 2);
		return send(control, size, inputSignal);
	}

	/** 停止作业并等待输出关闭和监督器回收 */
	async function stop(): Promise<void> {
		cancel();
		await exited;
	}

	const processHandle: IRunningProcess = {
		exited, stop, closeStdin, writeStdin: writeInput,
		...(terminal ? { writeTerminal: writeInput, resizeTerminal } : {}),
	};
	return { status: "started", shell, process: processHandle };
}
