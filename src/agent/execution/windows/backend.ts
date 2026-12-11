import { type Dirent, realpathSync } from "node:fs";
import { mkdtemp, readdir, rmdir, unlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";

import type {
	ICommandBackend, IExecutionBackend, IExecutionFailure, ILaunchRequest, IRunningProcess,
	TApplyPatchResult, TBackendExit, TBackendStart, TOutputChannel, TWriteScope,
} from "../types.js";
import { createWindowsFileBackend } from "./files.js";
import { startWindowsHost } from "./host.js";
import {
	containsWindowsPath, type IWindowsInvocation, windowsChildEnvironment, windowsInvocation,
} from "./invocation.js";
import type { IWindowsPatch } from "./patch.js";
import { resolveWindowsPath, withVerifiedWindowsPath } from "./paths.js";
import { startWindowsWorkspace, validateWindowsWorkspace } from "./workspace.js";

type TReceiveOutput = (channel: TOutputChannel, bytes: Uint8Array) => void;

const maxPatchReplyBytes: number = 1024 * 1024;

/**
 * 将系统诊断转换成本地执行工具可读文本
 * @param error 后端抛出的异常
 */
function describeError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * 返回工作区与受信任安装重叠时的能力限制
 * @param root 会话的真实工作区
 */
function checkWorkspaceOverlap(root: string): IExecutionFailure | undefined {
	const packageRoot: string = realpathSync.native(fileURLToPath(new URL("../../../../", import.meta.url)));
	const runtime: string = realpathSync.native(process.execPath);
	if (containsWindowsPath(root, packageRoot) || containsWindowsPath(root, runtime)) {
		return {
			status: "unavailable",
			message: "当前工作区包含 Nano 或其 Node.js 运行时。可用 listFiles、readFile 和 searchFiles 查看文件，"
				+ "本地命令和写入可在独立工作区调试。",
		};
	}

	return undefined;
}

/**
 * 只读检查工作区命令所需的路径、权限和模块
 * @param root 当前会话选定的真实执行根
 */
export async function windowsWorkspaceUnavailable(root: string): Promise<string | undefined> {
	try {
		const overlap: IExecutionFailure | undefined = checkWorkspaceOverlap(root);
		if (overlap !== undefined) {
			return overlap.message;
		}

		await validateWindowsWorkspace(root);
		createRequire(import.meta.url).resolve("@deepseek-ai/dsh-sandbox-windows-acl");
		return undefined;
	} catch (error) {
		return error instanceof Error && "code" in error && error.code === "MODULE_NOT_FOUND"
			? "缺少 Windows 工作区隔离依赖。" : describeError(error);
	}
}

/**
 * 创建受限制的运行临时目录，宿主操作的临时目录需独立于工作区
 * @param root 会话的真实工作区
 * @param scope 允许在其中创建临时文件的范围
 */
async function createScratch(root: string, scope: TWriteScope): Promise<string | IExecutionFailure> {
	if (scope === "workspace") {
		const overlap: IExecutionFailure | undefined = checkWorkspaceOverlap(root);
		if (overlap !== undefined) {
			return overlap;
		}

		await validateWindowsWorkspace(root);
	}

	const base: string = scope === "workspace" ? root : realpathSync.native(tmpdir());
	if (scope === "host" && containsWindowsPath(root, base)) {
		throw new Error("宿主临时目录位于当前工作区内，无法安全存放宿主运行文件。");
	}

	/**
	 * 在已经确认的目录内生成新的运行目录
	 * @param path 固定的父目录
	 */
	function make(path: string): Promise<string> {
		return mkdtemp(win32.join(path, ".nano-exec-"));
	}

	return withVerifiedWindowsPath(base, "directory", make);
}

/**
 * 清除独立运行目录，持有已确认的目录句柄并避免遍历重解析点
 * @param directory Nano 创建的临时目录或其后代
 */
async function cleanScratch(directory: string): Promise<void> {
	/**
	 * 检查并删除当前目录下的条目
	 * @param path 已核验且仍持有句柄的当前目录
	 */
	async function cleanContents(path: string): Promise<void> {
		const entries: Dirent[] = await readdir(path, { withFileTypes: true });
		for (const entry of entries) {
			const child: string = win32.join(path, entry.name);
			if (entry.isDirectory()) {
				await cleanScratch(child);
			} else {
				// unlink 只删除当前文件名，遇到符号链接也不写链接目标
				await unlink(child);
			}
		}
	}

	await withVerifiedWindowsPath(directory, "directory", cleanContents);
	await rmdir(directory);
}

/**
 * 清理本次执行的运行文件，在输出通道报告无法安全清除的路径
 * @param scratch Nano 创建的运行目录
 * @param onOutput 收集诊断输出的回调
 */
async function finishScratch(scratch: string, onOutput: TReceiveOutput): Promise<void> {
	try {
		await cleanScratch(scratch);
	} catch (error) {
		onOutput("stderr", Buffer.from(`\n无法清理运行目录 ${scratch}：${describeError(error)}\n`));
	}
}

/**
 * 在后端确认实际进程结束后清理本次使用的临时文件
 * @param process 原始进程树句柄
 * @param scratch Nano 创建的运行目录
 * @param onOutput 收集诊断输出的回调
 */
function withScratchCleanup(process: IRunningProcess, scratch: string, onOutput: TReceiveOutput): IRunningProcess {
	/** 进程树结束后释放其临时文件 */
	function cleanup(): Promise<void> {
		return finishScratch(scratch, onOutput);
	}

	return {
		exited: process.exited.finally(cleanup),
		writeStdin: process.writeStdin.bind(process),
		closeStdin: process.closeStdin.bind(process),
		...(process.writeTerminal === undefined ? {} : { writeTerminal: process.writeTerminal.bind(process) }),
		...(process.resizeTerminal === undefined ? {} : { resizeTerminal: process.resizeTerminal.bind(process) }),
		stop: process.stop.bind(process),
	};
}

/**
 * 通过平台后端启动命令或解释器，确认实际目录后交回进程树
 * @param request 已授权且解析过的启动请求
 * @param onOutput 作业标准流的接收者
 * @param signal 启动期取消信号
 * @param enablePty 当前入口是否开放可信宿主 PTY
 */
async function startCommand(
	request: ILaunchRequest, onOutput: TReceiveOutput, signal: AbortSignal, enablePty: boolean,
): Promise<TBackendStart> {
	if (request.inputMode === "pty" && (!enablePty || request.scope !== "host")) {
		return { status: "unavailable", message: "当前请求无法启动宿主 PTY。" };
	}

	let scratch: string | IExecutionFailure;
	try {
		signal.throwIfAborted();
		scratch = await createScratch(request.workspaceRoot, request.scope);
	} catch (error) {
		return { status: signal.aborted ? "cancelled" : "unavailable", message: describeError(error) };
	}

	if (typeof scratch !== "string") {
		return scratch;
	}

	let started: TBackendStart;
	try {
		/**
		 * 在持有临时目录句柄时写入源码并完成启动
		 * @param temp 已核验且无法被替换的临时目录
		 */
		async function useScratch(temp: string): Promise<TBackendStart> {
			let sourcePath: string | undefined;
			if (request.action.kind === "code") {
				const filename: string = request.action.language === "javascript" ? "source.mjs" : "source.py";
				sourcePath = win32.join(temp, filename);
				await writeFile(sourcePath, request.action.source, { flag: "wx", signal });
			}

			signal.throwIfAborted();
			/**
			 * 确认实际 cwd 后再调用授权范围对应的后端
			 * @param cwd 重新确认的实际工作目录
			 */
			async function launch(cwd: string): Promise<TBackendStart> {
				const invocation: IWindowsInvocation | IExecutionFailure =
					windowsInvocation({ ...request, cwd }, temp, sourcePath);
				if ("status" in invocation) {
					return invocation;
				}

				signal.throwIfAborted();
				return request.scope === "workspace"
					? startWindowsWorkspace(invocation, onOutput, signal)
					: startWindowsHost(invocation, onOutput, signal);
			}

			return withVerifiedWindowsPath(request.cwd, "directory", launch);
		}

		started = await withVerifiedWindowsPath(scratch, "directory", useScratch);
	} catch (error) {
		started = { status: signal.aborted ? "cancelled" : "spawn_failed", message: describeError(error) };
	}

	if (started.status === "started") {
		return { ...started, process: withScratchCleanup(started.process, scratch, onOutput) };
	}

	await finishScratch(scratch, onOutput);
	return started;
}

/** 源码入口用 Node 自身加载 TypeScript，发布入口直接使用构建产物 */
function patchWorkerArguments(): readonly string[] {
	const sourceMode: boolean = import.meta.url.endsWith(".ts");
	const script: URL = new URL(sourceMode ? "./sourcePatchWorker.mjs" : "./patchWorker.js", import.meta.url);
	return [fileURLToPath(script)];
}

/**
 * 判断可信子进程给出的 JSON 是否包含预期的补丁结果
 * @param value 解析出的 JSON
 */
function isPatchResult(value: unknown): value is TApplyPatchResult {
	if (typeof value !== "object" || !value || !("status" in value)) {
		return false;
	}

	switch (value.status) {
		case "applied":
		case "conflict":
			return "applied" in value && Array.isArray(value.applied) &&
				"conflicts" in value && Array.isArray(value.conflicts);
		case "cancelled":
		case "unavailable":
		case "spawn_failed":
		case "denied":
		case "invalid_input":
		case "not_found":
			return "message" in value && typeof value.message === "string";
	}

	return false;
}

/**
 * 将经过预检的补丁交给受限 Node worker，由同一个 Windows 约束写入
 * @param plan 跟随预检快照的补丁
 * @param signal 正在执行的工具调用生命周期
 */
async function writeWorkspacePatch(plan: IWindowsPatch, signal: AbortSignal): Promise<TApplyPatchResult> {
	const root: string = plan.workspaceRoot;
	let scratch: string | IExecutionFailure;
	try {
		scratch = await createScratch(root, "workspace");
	} catch (error) {
		return { status: signal.aborted ? "cancelled" : "unavailable", message: describeError(error) };
	}

	if (typeof scratch !== "string") {
		return scratch;
	}

	const output: Uint8Array[] = [];
	const diagnostics: Uint8Array[] = [];
	let bytes: number = 0;
	let diagnosticBytes: number = 0;
	/**
	 * 收集可信 worker 返回的有界结构化结果
	 * @param channel 输出通道
	 * @param chunk 本次收到的字节
	 */
	function receive(channel: TOutputChannel, chunk: Uint8Array): void {
		if (channel === "stdout") {
			bytes += chunk.byteLength;
			if (bytes <= maxPatchReplyBytes) {
				output.push(chunk);
			}
		} else if (channel === "stderr" && diagnosticBytes < 4096) {
			const part: Uint8Array = chunk.subarray(0, 4096 - diagnosticBytes);
			diagnostics.push(part);
			diagnosticBytes += part.byteLength;
		}
	}

	let tree: IRunningProcess | undefined;
	let settled: boolean = false;
	try {
		signal.throwIfAborted();
		const result: TBackendStart = await startWindowsWorkspace({
			workspaceRoot: root, cwd: root, program: process.execPath,
			args: patchWorkerArguments(), env: windowsChildEnvironment(root, scratch), inputMode: "pipe",
		}, receive, signal);
		if (result.status !== "started") {
			return result;
		}

		tree = result.process;
		await tree.writeStdin(JSON.stringify(plan), signal);
		await tree.closeStdin(signal);
		// worker 开始执行后等待受限写入的最终记录，以便保留部分已发生的修改
		const exited: TBackendExit = await tree.exited;
		settled = true;
		if (exited.status !== "exited") {
			return exited;
		}

		if (exited.exitCode !== 0 || bytes > maxPatchReplyBytes) {
			const detail: string = stripVTControlCharacters(Buffer.concat(diagnostics).toString("utf8")).trim();
			return {
				status: "spawn_failed",
				message: `受限补丁 worker 未返回完整结果（退出码 ${String(exited.exitCode)}）。 ${detail}`.trim(),
			};
		}

		const reply: unknown = JSON.parse(Buffer.concat(output).toString("utf8"));
		return isPatchResult(reply) ? reply : { status: "spawn_failed", message: "补丁 worker 返回了无效结果。" };
	} catch (error) {
		return { status: signal.aborted ? "cancelled" : "spawn_failed", message: describeError(error) };
	} finally {
		try {
			if (!settled) {
				await tree?.stop();
			}
		} finally {
			await finishScratch(scratch, receive);
		}
	}
}

interface IWindowsBackendOptions {
	/** 开发入口可开放宿主 PTY，发布入口在安装验收前保持关闭 */
	readonly enablePty?: boolean;
}

/**
 * 为 Windows x64 交互会话提供真实进程和结构化文件操作
 * @param options 当前入口实际启用的能力
 */
export function createWindowsExecutionBackend({ enablePty = false }: IWindowsBackendOptions = {}): IExecutionBackend {
	/**
	 * 在当前入口的能力范围内启动命令
	 * @param request 已验证并获准的启动请求
	 * @param onOutput 作业数据的接收者
	 * @param signal 启动期取消信号
	 */
	function start(request: ILaunchRequest, onOutput: TReceiveOutput, signal: AbortSignal): Promise<TBackendStart> {
		return startCommand(request, onOutput, signal, enablePty);
	}

	const commands: ICommandBackend = { start };
	return {
		commands, files: createWindowsFileBackend(writeWorkspacePatch),
		terminalAvailable: enablePty, resolvePath: resolveWindowsPath,
	};
}
