import type { Dirent } from "node:fs";
import { readdir } from "node:fs/promises";
import { win32 } from "node:path";

import { createFileBackend, type IDirectoryContents, type ITextFileReader } from "../files.js";
import type { IExecutionFailure, IFileBackend, TPreparedPatch } from "../types.js";
import { prepareWindowsPatch, type TWorkspacePatchWriter } from "./patch.js";
import { resolveWindowsPath, WindowsPathError, withVerifiedWindowsPath } from "./paths.js";

/**
 * 在目录句柄保护其路径时枚举条目
 * @param path 已经确认的候选目录
 * @param signal 当前读操作的取消信号
 */
async function directory(path: string, signal: AbortSignal): Promise<IDirectoryContents> {
	/**
	 * 只有目录实际打开后才访问其中的条目
	 * @param actual 由 Win32 句柄确认的绝对目录
	 */
	async function open(actual: string): Promise<IDirectoryContents> {
		signal.throwIfAborted();
		const children: Dirent[] = await readdir(actual, { withFileTypes: true });
		signal.throwIfAborted();
		return { path: actual, children };
	}

	return withVerifiedWindowsPath(path, "directory", open);
}

/**
 * 将文件工具的错误转换为可区别的工具反馈
 * @param error Win32 或输入产生的故障
 */
function failure(error: unknown): IExecutionFailure {
	const message: string = error instanceof Error ? error.message : "无法使用指定的文件。";
	if (error instanceof WindowsPathError && (error.code === 2 || error.code === 3)) {
		return { status: "not_found", message };
	}

	if (error instanceof WindowsPathError && error.code === 5) {
		return { status: "denied", message };
	}

	return { status: "unavailable", message };
}

/**
 * 为当前会话提供 Windows 文件接口
 * @param writeWorkspace 将计划送入 AclSandbox 的回调
 */
export function createWindowsFileBackend(writeWorkspace: TWorkspacePatchWriter): IFileBackend {
	/**
	 * 使用 Win32 已核验的句柄打开普通文件
	 * @param path 已解析的文件路径
	 * @param read 读取同一个实际文件的操作
	 */
	function file<T>(path: string, read: (actual: string, handle: ITextFileReader) => Promise<T>): Promise<T> {
		return withVerifiedWindowsPath(path, "file", read);
	}

	/**
	 * 预检 Windows 补丁并绑定工作区写入
	 * @param root 真实工作区根
	 * @param patch 原始补丁
	 * @param signal 预检取消信号
	 * @param versions 本会话内模型读取过的文件版本
	 */
	function preparePatch(
		root: string, patch: string, signal: AbortSignal, versions?: ReadonlyMap<string, string>,
	): Promise<TPreparedPatch> {
		return prepareWindowsPatch(root, patch, signal, writeWorkspace, versions);
	}

	return createFileBackend({
		separator: win32.sep, join: win32.join.bind(win32), relative: win32.relative.bind(win32),
		directory, file, failure, preparePatch, resolvePath: resolveWindowsPath,
	});
}
