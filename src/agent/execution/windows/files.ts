import { createHash } from "node:crypto";
import type { Dirent } from "node:fs";
import { readdir } from "node:fs/promises";
import { win32 } from "node:path";
import { setImmediate } from "node:timers/promises";

import { z } from "zod";

import type {
	IExecutionFailure, IFileBackend, TListFilesResult, TReadFileResult, TSearchFilesResult,
} from "../types.js";
import { prepareWindowsPatch, type TWorkspacePatchWriter } from "./patch.js";
import { type IWindowsFileHandle, WindowsPathError, withVerifiedWindowsPath } from "./paths.js";

type TDirectoryPage = Extract<TListFilesResult, { status: "ok" }>;
type TDirectoryEntry = TDirectoryPage["entries"][number];
type TReadLine = Extract<TReadFileResult, { status: "ok" }>["lines"][number];
type TSearchPage = Extract<TSearchFilesResult, { status: "ok" }>;

interface IDirectoryContents {
	/** 从已打开的目录还原的实际路径 */
	path: string;
	/** 以稳定名称顺序排列的子项 */
	children: Dirent[];
}

interface ICursor {
	/** 绑定目录、查询与翻页行为的摘要 */
	scope: string;
	/** 此页最后一个返回的条目或文件排序键 */
	key: string;
	/** 文本查询的续读行号 */
	line?: number | undefined;
}

const cursorSchema: z.ZodType<ICursor> = z.strictObject({
	scope: z.string().length(64), key: z.string().min(1), line: z.number().int().positive().optional(),
});

class BinaryFileError extends Error {
	/** 从文件头识别出的 MIME 类型 */
	public readonly fileType: string;

	/**
	 * 表示文件无法作为 UTF-8 文本返回
	 * @param fileType 文件头或解码结果给出的类别
	 */
	public constructor(fileType: string) {
		super("文件包含二进制内容或使用不支持的文本编码。");
		this.fileType = fileType;
	}
}

/** 限制单独一行所消耗的解析内存 */
const MAX_LINE_UNITS: number = 4 * 1024 * 1024;
/** 限制一次文本读取返回给模型的文本量 */
const MAX_PAGE_BYTES: number = 16 * 1024;

/**
 * 对比较键使用确定性顺序，不依赖进程的语言环境
 * @param first 第一项
 * @param second 第二项
 */
function byName(first: Dirent, second: Dirent): number {
	return first.name < second.name ? -1 : (first.name === second.name ? 0 : 1);
}

/**
 * 以固定查询条件生成可校验的游标作用域
 * @param path 已经核验的真实目录
 * @param query 字面量查询或目录列表标记
 */
function cursorScope(path: string, query?: string): string {
	return createHash("sha256").update(JSON.stringify([path, query])).digest("hex");
}

/**
 * 拒绝其他搜索或目录的游标
 * @param token 上一页给出的游标
 * @param scope 当前查询作用域
 */
function readCursor(token: string | undefined, scope: string): ICursor | undefined {
	if (token === undefined) {
		return undefined;
	}

	try {
		const value: unknown = JSON.parse(Buffer.from(token, "base64url").toString("utf8"));
		const cursor: ICursor = cursorSchema.parse(value);
		if (cursor.scope === scope) {
			return cursor;
		}
	} catch {
		// 输入不是本工具生成的有效游标时统一按格式错误处理
	}

	throw new Error("续读游标与当前目录或查询不匹配。");
}

/**
 * 构造依照稳定对象位置继续读取的游标
 * @param cursor 当前查询和最后已返回位置
 */
function pageCursor(cursor: ICursor): string {
	return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}

/**
 * 在目录句柄保护其路径时枚举实际目录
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
		return { path: actual, children: children.sort(byName) };
	}

	return withVerifiedWindowsPath(path, "directory", open);
}

/**
 * 识别常见二进制格式或不可作为普通文本返回的编码
 * @param bytes 首次读取的字节
 */
function binaryType(bytes: Buffer): string | undefined {
	const prefix: string = bytes.subarray(0, 8).toString("hex");
	if (prefix.startsWith("89504e470d0a1a0a")) {
		return "image/png";
	}

	if (prefix.startsWith("ffd8ff")) {
		return "image/jpeg";
	}

	if (prefix.startsWith("504b0304")) {
		return "application/zip";
	}

	if (prefix.startsWith("255044462d")) {
		return "application/pdf";
	}

	if (prefix.startsWith("fffe") || prefix.startsWith("feff")) {
		return "text/plain; charset=utf-16";
	}

	return undefined;
}

/**
 * 增量读取保持原始行号的 UTF-8 文本，拒绝任意二进制数据
 * @param handle Win32 验证过的实际文件
 * @param signal 关闭读取时失效
 */
async function* textLines(handle: IWindowsFileHandle, signal: AbortSignal): AsyncGenerator<TReadLine> {
	const buffer: Buffer = Buffer.alloc(65536);
	const decoder: TextDecoder = new TextDecoder("utf-8", { fatal: true });
	let first: boolean = true;
	let pending: string = "";
	let line: number = 1;
	for (;;) {
		signal.throwIfAborted();
		const length: number = handle.read(buffer);
		const bytes: Buffer = buffer.subarray(0, length);
		if (first) {
			const type: string | undefined = binaryType(bytes);
			if (type !== undefined) {
				throw new BinaryFileError(type);
			}

			first = false;
		}

		if (bytes.includes(0)) {
			throw new BinaryFileError("application/octet-stream");
		}

		try {
			pending += decoder.decode(bytes, { stream: length > 0 });
		} catch {
			throw new BinaryFileError("application/octet-stream");
		}

		let offset: number = 0;
		for (;;) {
			const end: number = pending.indexOf("\n", offset);
			if (end < 0) {
				break;
			}

			let text: string = pending.slice(offset, end);
			if (text.endsWith("\r")) {
				text = text.slice(0, -1);
			}

			yield { line, text };
			line++;
			offset = end + 1;
		}

		pending = pending.slice(offset);
		if (pending.length > MAX_LINE_UNITS) {
			throw new Error("文件包含超过 4 Mi 字符的单行文本。");
		}

		if (length === 0) {
			if (pending !== "") {
				yield { line, text: pending };
			}

			return;
		}

		await setImmediate();
	}
}

/**
 * 读取当前文件的有界行页
 * @param path 用于文件读取的绝对真实路径
 * @param start 首行，从 1 开始
 * @param limit 一页中的最大行数
 * @param signal 读取取消信号
 */
async function readPage(path: string, start: number, limit: number, signal: AbortSignal): Promise<TReadFileResult> {
	/**
	 * 从同一已核验句柄读取本页的实际数据
	 * @param actual 文件的实际绝对路径
	 * @param handle 文件以读权限打开的句柄
	 */
	async function read(actual: string, handle: IWindowsFileHandle): Promise<TReadFileResult> {
		const lines: TReadLine[] = [];
		let used: number = 0;
		try {
			for await (const line of textLines(handle, signal)) {
				if (line.line < start) {
					continue;
				}

				const bytes: number = Buffer.byteLength(line.text);
				if (lines.length >= limit || (lines.length > 0 && used + bytes > MAX_PAGE_BYTES)) {
					return { status: "ok", path: actual, lines, nextLine: line.line };
				}

				lines.push(line);
				used += bytes;
			}
		} catch (error) {
			if (error instanceof BinaryFileError) {
				return { status: "binary", path: actual, fileType: error.fileType, message: error.message };
			}

			throw error;
		}

		return { status: "ok", path: actual, lines };
	}

	return withVerifiedWindowsPath(path, "file", read);
}

/**
 * 枚举普通文件，跳过不跟随的链接或不可访问的分支
 * @param root 范围内的候选目录
 * @param signal 搜索取消信号
 */
async function* filesBelow(root: IDirectoryContents, signal: AbortSignal): AsyncGenerator<string> {
	for (const entry of root.children) {
		signal.throwIfAborted();
		const path: string = win32.join(root.path, entry.name);
		if (entry.isFile()) {
			yield path;
		} else if (entry.isDirectory()) {
			let children: IDirectoryContents;
			try {
				children = await directory(path, signal);
			} catch {
				signal.throwIfAborted();
				continue;
			}

			yield* filesBelow(children, signal);
		}
	}
}

/**
 * 将文件工具的错误转换为可区别的工具反馈
 * @param error Win32 或输入产生的故障
 */
function fileFailure(error: unknown): IExecutionFailure {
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
 * 读取一个匹配文件，二进制或者已不可访问时跳过该对象
 * @param path 候选的文件路径
 * @param query 字面量关键词
 * @param after 此文件内已返回的最后一行
 * @param limit 最多收集的匹配数量
 * @param signal 读取取消信号
 */
async function searchFile(
	path: string, query: string, after: number, limit: number, signal: AbortSignal,
): Promise<TSearchPage["matches"]> {
	/**
	 * 搜索在同一已核验句柄上读取的文本
	 * @param actual 打开的实际文件
	 * @param handle 真实对象句柄
	 */
	async function search(actual: string, handle: IWindowsFileHandle): Promise<TSearchPage["matches"]> {
		const matches: TSearchPage["matches"] = [];
		for await (const line of textLines(handle, signal)) {
			if (line.line > after && line.text.includes(query)) {
				matches.push({ path: actual, ...line });
				if (matches.length === limit) {
					break;
				}
			}
		}

		return matches;
	}

	try {
		return await withVerifiedWindowsPath(path, "file", search);
	} catch {
		signal.throwIfAborted();
		return [];
	}
}

/**
 * 以目录分量排序形成与深度优先枚举一致的稳定搜索键
 * @param directoryPath 查询的实际起点
 * @param filePath 已遍历的文件
 */
function searchKey(directoryPath: string, filePath: string): string {
	return win32.relative(directoryPath, filePath).replaceAll("\\", "\u0000");
}

/**
 * 为当前会话提供 Windows 文件接口，绑定实际受限写入流程
 * @param writeWorkspace 将计划送入 AclSandbox 的回调
 */
export function createWindowsFileBackend(writeWorkspace: TWorkspacePatchWriter): IFileBackend {
	/**
	 * 按确定的目录顺序返回当前页
	 * @param request 已解析目录和续读范围
	 * @param signal 本次列表的取消信号
	 */
	async function listFiles(
		request: Parameters<IFileBackend["listFiles"]>[0], signal: AbortSignal,
	): Promise<TListFilesResult> {
		let contents: IDirectoryContents;
		try {
			contents = await directory(request.path, signal);
		} catch (error) {
			signal.throwIfAborted();
			return fileFailure(error);
		}

		const scope: string = cursorScope(contents.path);
		let cursor: ICursor | undefined;
		try {
			cursor = readCursor(request.cursor, scope);
		} catch {
			return { status: "invalid_input", message: "续读游标与当前目录不匹配。" };
		}

		const limit: number = request.limit ?? 50;
		const entries: TDirectoryEntry[] = [];
		let last: string = "";
		for (const child of contents.children) {
			signal.throwIfAborted();
			if (cursor !== undefined && child.name <= cursor.key) {
				continue;
			}

			if (entries.length === limit) {
				return { status: "ok", directory: contents.path, entries, nextCursor: pageCursor({ scope, key: last }) };
			}

			const path: string = win32.join(contents.path, child.name);
			const kind: TDirectoryEntry["type"] = child.isSymbolicLink() ? "symlink"
				: (child.isDirectory() ? "directory" : (child.isFile() ? "file" : "other"));
			entries.push({ path, type: kind });
			last = child.name;
		}

		return { status: "ok", directory: contents.path, entries };
	}

	/**
	 * 按行读取普通文件，向调用方报告二进制类型
	 * @param request 已解析文件和分页范围
	 * @param signal 本次读取的取消信号
	 */
	async function readFile(
		request: Parameters<IFileBackend["readFile"]>[0], signal: AbortSignal,
	): Promise<TReadFileResult> {
		try {
			return await readPage(request.path, request.startLine ?? 1, request.maxLines ?? 100, signal);
		} catch (error) {
			signal.throwIfAborted();
			return fileFailure(error);
		}
	}

	/**
	 * 按字面量查找目录下的文本，用文件排序键与行号继续查询
	 * @param request 已解析目录、关键词和续读位置
	 * @param signal 本次搜索的取消信号
	 */
	async function searchFiles(
		request: Parameters<IFileBackend["searchFiles"]>[0], signal: AbortSignal,
	): Promise<TSearchFilesResult> {
		let contents: IDirectoryContents;
		try {
			contents = await directory(request.path, signal);
		} catch (error) {
			signal.throwIfAborted();
			return fileFailure(error);
		}

		const scope: string = cursorScope(contents.path, request.query);
		let cursor: ICursor | undefined;
		try {
			cursor = readCursor(request.cursor, scope);
		} catch {
			return { status: "invalid_input", message: "续读游标与当前搜索范围或字面量查询不匹配。" };
		}

		const matches: TSearchPage["matches"] = [];
		const limit: number = request.limit ?? 20;
		for await (const path of filesBelow(contents, signal)) {
			const key: string = searchKey(contents.path, path);
			if (cursor !== undefined && key < cursor.key) {
				continue;
			}

			const line: number = cursor !== undefined && cursor.key === key ? (cursor.line ?? 0) : 0;
			matches.push(...await searchFile(path, request.query, line, limit + 1 - matches.length, signal));
			if (matches.length > limit) {
				matches.pop();
				const last: TSearchPage["matches"][number] | undefined = matches.at(-1);
				if (last !== undefined) {
					return {
						status: "ok", directory: contents.path, matches,
						nextCursor: pageCursor({ scope, key: searchKey(contents.path, last.path), line: last.line }),
					};
				}
			}
		}

		return { status: "ok", directory: contents.path, matches };
	}

	/**
	 * 从原始多文件补丁构造等待权限判定的计划
	 * @param workspaceRoot 当前真实工作区根
	 * @param patch 用户或模型传来的补丁文本
	 * @param signal 预检取消信号
	 */
	function preparePatch(
		workspaceRoot: string, patch: string, signal: AbortSignal,
	): ReturnType<IFileBackend["preparePatch"]> {
		return prepareWindowsPatch(workspaceRoot, patch, signal, writeWorkspace);
	}

	return { listFiles, readFile, searchFiles, preparePatch };
}
