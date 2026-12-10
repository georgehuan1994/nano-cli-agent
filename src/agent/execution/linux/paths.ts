import { type BigIntStats, constants, type Dirent } from "node:fs";
import { type FileHandle, open, readdir, readlink } from "node:fs/promises";
import { basename, isAbsolute, relative, resolve } from "node:path";

import type { IDirectoryContents } from "../files.js";
import type { IExecutionFailure, IResolvePathRequest, TResolvedPath } from "../types.js";

const O_PATH: number = 0x200000;
const protectedTrees: readonly string[] = ["/dev", "/proc", "/sys"];

/**
 * 判断 Linux 实际路径是否属于指定目录
 * @param root 已核验或固定的目录
 * @param path 要比较的绝对路径
 */
export function containsLinuxPath(root: string, path: string): boolean {
	const child: string = relative(root, path);
	return child !== ".." && !child.startsWith("../") && !isAbsolute(child);
}

/**
 * 对工作区相对路径及 POSIX 绝对路径应用一致规则
 * @param root 会话工作区根
 * @param input 原始工具路径
 */
export function normalizeLinuxPath(root: string, input: string): string {
	if (input === "" || input.includes("\u0000")) {
		throw new Error("需要有效的绝对路径或工作区相对路径。");
	}

	const path: string = resolve(root, input);
	for (const tree of protectedTrees) {
		if (containsLinuxPath(tree, path)) {
			throw new Error(`文件工具拒绝访问 Linux 系统路径 ${path}`);
		}
	}

	return path;
}

/**
 * 取只在本进程 fd 存活期间有效的目录或文件路径
 * @param handle 持有的文件描述符
 */
export function fdPath(handle: FileHandle): string {
	return `/proc/self/fd/${String(handle.fd)}`;
}

/**
 * 核对目录或文件仍可从预期位置到达
 * @param handle 已打开的实际对象
 * @param expected 校验过的原始绝对路径
 */
export async function verifyLinuxPath(handle: FileHandle, expected: string): Promise<void> {
	if (await readlink(fdPath(handle)) !== expected) {
		throw new Error(`打开的路径已移动或删除 ${expected}`);
	}
}

/**
 * 沿真实目录句柄逐段打开路径，叶子仅以 O_PATH 打开以免产生设备 IO
 * @param path 已解析的绝对路径
 * @param type 期望普通目录或普通文件
 */
export async function openLinuxPath(path: string, type: "directory" | "file"): Promise<FileHandle> {
	const absolute: string = normalizeLinuxPath("/", path);
	const components: string[] = absolute.slice(1).split("/").filter(Boolean);
	let handle: FileHandle = await open("/", O_PATH | constants.O_DIRECTORY);
	try {
		for (let index: number = 0; index < components.length; index++) {
			const child: string | undefined = components[index];
			if (child === undefined) {
				break;
			}

			const directory: boolean = index !== components.length - 1 || type === "directory";
			const next: FileHandle = await open(`${fdPath(handle)}/${child}`,
				O_PATH | constants.O_NOFOLLOW | (directory ? constants.O_DIRECTORY : 0));
			await handle.close();
			handle = next;
		}

		const stat: BigIntStats = await handle.stat({ bigint: true });
		if (!(type === "file" ? stat.isFile() : stat.isDirectory())) {
			throw new Error(`拒绝符号链接或不支持的文件类型 ${absolute}`);
		}

		await verifyLinuxPath(handle, absolute);
		return handle;
	} catch (error) {
		await handle.close();
		throw error;
	}
}

/**
 * 经已打开的目录枚举，避免按换入的路径读取其他目录
 * @param path 预期目录
 * @param signal 当前读取的有效期
 */
export async function listLinuxDirectory(path: string, signal: AbortSignal): Promise<IDirectoryContents> {
	const handle: FileHandle = await openLinuxPath(path, "directory");
	try {
		signal.throwIfAborted();
		const children: Dirent[] = await readdir(fdPath(handle), { withFileTypes: true });
		await verifyLinuxPath(handle, path);
		signal.throwIfAborted();
		return { path, children };
	} finally {
		await handle.close();
	}
}

/**
 * 从同一个经过验证的普通文件创建读句柄
 * @param handle 已核验的 O_PATH 句柄
 */
export function openLinuxRead(handle: FileHandle): Promise<FileHandle> {
	return open(fdPath(handle), constants.O_RDONLY | constants.O_NONBLOCK);
}

/**
 * 衔接 Linux 文件打开错误与稳定工具状态
 * @param error 文件读取或路径核验错误
 */
export function linuxFileFailure(error: unknown): IExecutionFailure {
	const message: string = error instanceof Error ? error.message : "无法读取 Linux 文件。";
	const code: string | undefined = (error as NodeJS.ErrnoException | undefined)?.code;
	if (code === "ENOENT") {
		return { status: "not_found", message };
	}

	if (code === "EACCES" || code === "EPERM" || code === "ELOOP" || code === "ENOTDIR") {
		return { status: "denied", message };
	}

	return { status: "unavailable", message };
}

/**
 * 解析工作目录或结构化文件工具使用的目标
 * @param request 会话固定的工作区、目标和预期类型
 * @param signal 当前工具调用的有效期
 */
export async function resolveLinuxPath(request: IResolvePathRequest, signal: AbortSignal): Promise<TResolvedPath> {
	signal.throwIfAborted();
	try {
		const path: string = normalizeLinuxPath(request.workspaceRoot, request.path);
		const handle: FileHandle = await openLinuxPath(path, request.type);
		await handle.close();
		signal.throwIfAborted();
		return { status: "resolved", path };
	} catch (error) {
		signal.throwIfAborted();
		return linuxFileFailure(error);
	}
}

/**
 * 通过目录句柄取得一个普通叶子的定位路径
 * @param parent 已打开的父目录
 * @param path 原来的绝对文件路径
 */
export function linuxLeaf(parent: FileHandle, path: string): string {
	return `${fdPath(parent)}/${basename(path)}`;
}
