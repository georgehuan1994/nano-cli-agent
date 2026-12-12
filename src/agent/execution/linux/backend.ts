import { type FileHandle, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";

import { createFileBackend, type IFileAccess, type ITextFileReader } from "../files.js";
import type {
	ICommandBackend, IExecutionBackend, ILaunchRequest, IRunningProcess, TApplyPatchResult, TBackendExit, TBackendStart,
	TOutputChannel, TPreparedPatch, TWriteScope,
} from "../types.js";
import { type ILinuxPatch, prepareLinuxPatch } from "./patch.js";
import { linuxFileFailure, listLinuxDirectory, openLinuxPath, openLinuxRead, resolveLinuxPath } from "./paths.js";
import {
	findLinuxPython, linuxChildEnvironment, linuxExecutionUnavailable, startLinuxProcess, type TLinuxOutput,
} from "./process.js";

const maxPatchResponseBytes: number = 8 * 1024 * 1024;

/**
 * 从经核验的句柄读取内容，防止替换路径改变读取对象
 * @param path 预期的实际文件
 * @param read 在同一份文件内容上执行的读取
 */
const readLinuxFile: IFileAccess["file"] = async <T>(
	path: string, read: (actual: string, handle: ITextFileReader) => Promise<T>,
): Promise<T> => {
	const descriptor: FileHandle = await openLinuxPath(path, "file");
	try {
		const file: FileHandle = await openLinuxRead(descriptor);
		try {
			/**
			 * 从当前读取位置接收下一块内容
			 * @param buffer 单次读取缓冲区
			 */
			async function receive(buffer: Buffer): Promise<number> {
				return (await file.read(buffer)).bytesRead;
			}

			return await read(path, { read: receive });
		} finally {
			await file.close();
		}
	} finally {
		await descriptor.close();
	}
};

/**
 * 保留已启动源码文件直到解释器结束
 * @param request 已授权的代码请求
 * @param env 筛选过的执行环境
 * @param output 标准流和 PTY 的接收者
 * @param signal 本次启动的有效期
 */
async function runSource(
	request: ILaunchRequest, env: Record<string, string>, output: TLinuxOutput, signal: AbortSignal,
): Promise<TBackendStart> {
	if (request.action.kind !== "code") {
		throw new Error("Linux 源码请求无效。");
	}

	const { language, source }: typeof request.action = request.action;
	const python: boolean = language === "python";
	const program: string | undefined = python ? findLinuxPython(request.workspaceRoot, env["PATH"] ?? "")
		: process.execPath;
	if (program === undefined) {
		return { status: "unavailable", message: "没有可用的 python3。" };
	}

	const scratch: string = await mkdtemp("/tmp/nano-source-");
	let retained: boolean = false;
	try {
		const path: string = join(scratch, python ? "source.py" : "source.mjs");
		await writeFile(path, source, { mode: 0o600, flag: "wx", signal });
		const started: TBackendStart = await startLinuxProcess(
			request, program, python ? ["-u", path] : [path], env, output, signal,
		);
		if (started.status !== "started") {
			return started;
		}

		/**
		 * 作业和解释器都完成后清理源码
		 * @param result 作业实际退出结果
		 */
		async function cleanup(result: TBackendExit): Promise<TBackendExit> {
			await rm(scratch, { recursive: true, force: true });
			return result;
		}

		retained = true;
		const processHandle: IRunningProcess = started.process;
		const exited: Promise<TBackendExit> = processHandle.exited.then(cleanup);

		/** 停止解释器并等待源码清理完成 */
		async function stop(): Promise<void> {
			await processHandle.stop();
			await exited;
		}

		return { ...started, process: { ...processHandle, exited, stop } };
	} finally {
		if (!retained) {
			await rm(scratch, { recursive: true, force: true });
		}
	}
}

/**
 * 提交已预检补丁并获取 worker 的隔离内结果
 * @param plan 冻结的补丁计划
 * @param scope 实际批准的写入范围
 * @param signal 当前应用的有效期
 */
async function writePatch(plan: ILinuxPatch, scope: TWriteScope, signal: AbortSignal): Promise<TApplyPatchResult> {
	const sourceMode: boolean = import.meta.url.endsWith(".ts");
	const worker: string = fileURLToPath(new URL(sourceMode ? "./sourcePatchWorker.mjs" : "./patchWorker.js",
		import.meta.url));
	const output: Buffer[] = [];
	let size: number = 0;
	/**
	 * 收集可信 worker 返回的有界结果
	 * @param channel 标准流通道
	 * @param bytes worker 当前输出
	 */
	function receive(channel: TOutputChannel, bytes: Uint8Array): void {
		if (channel === "stdout") {
			size += bytes.byteLength;
			if (size <= maxPatchResponseBytes) {
				output.push(Buffer.from(bytes));
			}
		}
	}

	const result: TBackendStart = await startLinuxProcess({
		workspaceRoot: plan.root, cwd: plan.root, scope, inputMode: "pipe", description: "应用补丁",
		action: { kind: "command", command: "applyPatch" },
	}, process.execPath, [worker, scope], linuxChildEnvironment(plan.root), receive, signal);
	if (result.status !== "started") {
		return result;
	}

	const processHandle: IRunningProcess = result.process;
	const protocolSignal: AbortSignal = new AbortController().signal;
	let finished: boolean = false;
	let cancellation: Promise<void> | undefined;

	/** 无法交付取消时，使用监督器结束作业 */
	function stopWorker(): Promise<void> {
		return processHandle.stop();
	}

	/** 让 worker 停止后续变更并报告已发生的操作 */
	function cancelPatch(): void {
		cancellation ??= processHandle.writeStdin("cancel\n", protocolSignal).catch(stopWorker);
	}

	try {
		signal.throwIfAborted();
		const submitted: Promise<void> = processHandle.writeStdin(`${JSON.stringify(plan)}\n`, protocolSignal);
		signal.addEventListener("abort", cancelPatch, { once: true });
		await submitted;

		const exit: TBackendExit = await result.process.exited;
		finished = true;
		if (exit.status !== "exited") {
			return exit;
		}

		if (exit.exitCode !== 0 || size === 0 || size > maxPatchResponseBytes) {
			return { status: "spawn_failed", message: "Linux 补丁 worker 未返回完整结果。" };
		}

		return JSON.parse(Buffer.concat(output).toString("utf8")) as TApplyPatchResult;
	} catch (error) {
		return { status: signal.aborted ? "cancelled" : "spawn_failed",
			message: error instanceof Error ? stripVTControlCharacters(error.message) : "Linux 补丁写入失败。" };
	} finally {
		signal.removeEventListener("abort", cancelPatch);
		if (!finished) {
			await processHandle.stop();
		}

		await cancellation;
	}
}

/** 在 Linux x64 上提供本地执行和结构化文件工具 */
export function createLinuxExecutionBackend(): IExecutionBackend {
	const unavailable: string | undefined = linuxExecutionUnavailable();
	if (unavailable !== undefined) {
		process.stderr.write(`${unavailable}\n`);
	}

	/**
	 * 启动实际 Bash 命令或解释器
	 * @param request 会话已解析并授权的请求
	 * @param onOutput 作业输出的接收者
	 * @param signal 启动的有效期
	 */
	const start: ICommandBackend["start"] = async (request, onOutput, signal): Promise<TBackendStart> => {
		if (unavailable !== undefined) {
			return { status: "unavailable", message: unavailable, scope: request.scope, cwd: request.cwd };
		}

		const env: Record<string, string> = linuxChildEnvironment(request.workspaceRoot);
		return request.action.kind === "command"
			? startLinuxProcess(request, "/usr/bin/bash", ["--noprofile", "--norc", "-c", request.action.command],
					env, onOutput, signal, "bash")
			: runSource(request, env, onOutput, signal);
	};

	/**
	 * 预检文件并为实际工作范围绑定 worker
	 * @param root 启动时解析的工作区根
	 * @param patch 用户或模型提供的补丁
	 * @param signal 本次预检的有效期
	 */
	function preparePatch(root: string, patch: string, signal: AbortSignal): Promise<TPreparedPatch> {
		return unavailable !== undefined ? Promise.resolve({ status: "unavailable", message: unavailable })
			: prepareLinuxPatch(root, patch, signal, writePatch);
	}

	return {
		commands: { start }, terminalAvailable: unavailable === undefined, resolvePath: resolveLinuxPath,
		files: createFileBackend({
			separator: sep, join, relative, directory: listLinuxDirectory, file: readLinuxFile,
			failure: linuxFileFailure, preparePatch, resolvePath: resolveLinuxPath,
		}),
	};
}
