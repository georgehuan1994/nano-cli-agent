import { createHash, type Hash } from "node:crypto";
import type { Dirent } from "node:fs";
import { posix } from "node:path";
import { setImmediate } from "node:timers/promises";

import { z } from "zod";

import { gitReferencePaths } from "../sessions/fileCandidates.js";
import { findGitWorktree, type IGitWorktree } from "../sessions/workspace.js";
import type {
	IExecutionBackend, IExecutionFailure, IFileBackend, IFileQueryPage, IReadFileInput, ISearchFilesInput,
	TFindFilesResult, TListFilesResult, TReadFileResult, TResolvedPath, TSearchFilesResult,
} from "./types.js";

type TDirectoryPage = Extract<TListFilesResult, { status: "ok" }>;
type TDirectoryEntry = TDirectoryPage["entries"][number];
type TReadLine = Extract<TReadFileResult, { status: "ok" }>["lines"][number];
type TSkipped = NonNullable<IFileQueryPage["skipped"]>;
type TSearchPage = Extract<TSearchFilesResult, { status: "ok" }>;

export interface ITextFileReader {
	/** 已核验文件的全部字节数，未知大小的流只按分页需求读取 */
	readonly size?: number;
	/** 从已经核验的普通文件读取下一段字节 */
	read(buffer: Buffer): number | Promise<number>;
}

export interface IFileAccess {
	/** 真实磁盘后端复核 Git 候选，内存树不绑定本机路径 */
	readonly resolvePath?: IExecutionBackend["resolvePath"];
	/** 当前平台的路径分隔符 */
	readonly separator: string;
	/** 拼接目录和单个子条目 */
	readonly join: (directory: string, name: string) => string;
	/** 获取相对搜索根的路径 */
	readonly relative: (root: string, path: string) => string;
	/** 在持有已核验目录时枚举条目 */
	readonly directory: (path: string, signal: AbortSignal) => Promise<IDirectoryContents>;
	/** 读取实际打开的普通文件 */
	readonly file: <T>(path: string, read: (actual: string, handle: ITextFileReader) => Promise<T>) => Promise<T>;
	/** 将底层文件错误映射为工具状态 */
	readonly failure: (error: unknown) => IExecutionFailure;
	/** 预检补丁并绑定平台的提交流程 */
	readonly preparePatch: IFileBackend["preparePatch"];
}

type TChild = Pick<Dirent, "name" | "isFile" | "isDirectory" | "isSymbolicLink">;

export interface IDirectoryContents {
	/** 从已打开的目录还原的实际路径 */
	path: string;
	/** 以稳定名称顺序排列的子项 */
	children: TChild[];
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

interface ITextPart extends TReadLine {
	/** 本段尚未读到行尾 */
	continued?: true;
}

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
export const MAX_FILE_PAGE_BYTES: number = 16 * 1024;

/**
 * 对比较键使用确定性顺序，不依赖进程的语言环境
 * @param first 第一项
 * @param second 第二项
 */
function byName(first: TChild, second: TChild): number {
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
 * @param handle 平台核验过的实际文件
 * @param signal 关闭读取时失效
 */
async function* textParts(handle: ITextFileReader, signal: AbortSignal): AsyncGenerator<ITextPart> {
	const buffer: Buffer = Buffer.alloc(65536);
	const decoder: TextDecoder = new TextDecoder("utf-8", { fatal: true });
	let first: boolean = true;
	let pending: string = "";
	let line: number = 1;
	let continued: boolean = false;
	for (;;) {
		signal.throwIfAborted();
		const length: number = await handle.read(buffer);
		signal.throwIfAborted();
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
			continued = false;
			line++;
			offset = end + 1;
		}

		pending = pending.slice(offset);
		// TextDecoder 不会拆开码点，保留最后一个字符以识别跨缓冲区的 CRLF
		if (pending.length > MAX_FILE_PAGE_BYTES && length > 0) {
			const end: number = pending.endsWith("\r") ? pending.length - 1 : pending.length;
			yield { line, text: pending.slice(0, end), continued: true };
			continued = true;
			pending = pending.slice(end);
		}

		if (length === 0) {
			if (pending !== "" || continued) {
				yield { line, text: pending };
			}

			return;
		}

		await setImmediate();
	}
}

/**
 * 对同类跳过项计数，避免把所有路径塞进模型上下文
 * @param skipped 当前页的跳过统计
 * @param reason 当前对象的跳过原因
 */
function skip(skipped: TSkipped, reason: keyof TSkipped): void {
	skipped[reason] = (skipped[reason] ?? 0) + 1;
}

/**
 * 搜索需要完整的字面量行，独立限制临时拼接空间
 * @param handle 已核验的文件句柄
 * @param signal 本次搜索的有效期
 * @param skipped 本次搜索跳过的行
 */
async function* textLines(
	handle: ITextFileReader, signal: AbortSignal, skipped: TSkipped,
): AsyncGenerator<TReadLine> {
	let pending: string = "";
	let tooLong: boolean = false;
	for await (const part of textParts(handle, signal)) {
		if (!tooLong && pending.length + part.text.length > MAX_LINE_UNITS) {
			// 仅跳过超限行，保留同一文件中前后的普通命中
			tooLong = true;
			skip(skipped, "longLine");
			pending = "";
		}

		if (!tooLong) {
			pending += part.text;
		}

		if (part.continued !== true) {
			if (!tooLong) {
				yield { line: part.line, text: pending };
			}

			pending = "";
			tooLong = false;
		}
	}
}

/**
 * 读取当前文件的有界行页，不为超长单行等待整个文件
 * @param access 平台文件访问
 * @param request 实际路径和期望行列
 * @param signal 读取取消信号
 * @param pageLimit 当前模型可接收的最大码点数
 */
async function readPage(
	access: IFileAccess, request: IReadFileInput, signal: AbortSignal, pageLimit: number,
): Promise<TReadFileResult> {
	const { startLine = 1, startColumn = 1, maxLines = 100 }: IReadFileInput = request;

	/**
	 * 从同一已核验句柄读取本页的实际数据
	 * @param actual 文件的实际绝对路径
	 * @param handle 文件以读权限打开的句柄
	 */
	async function read(actual: string, handle: ITextFileReader): Promise<TReadFileResult> {
		const lines: TReadLine[] = [];
		let bytes: number = 0;
		let points: number = 0;
		let column: number = 1;
		let text: string = "";
		try {
			for await (const part of textParts(handle, signal)) {
				const { line }: ITextPart = part;
				if (line < startLine) {
					continue;
				}

				if (lines.length >= maxLines) {
					return { status: "ok", path: actual, lines, nextLine: line };
				}

				const from: number = line === startLine ? startColumn : 1;
				for (const character of part.text) {
					if (column < from) {
						column++;
						continue;
					}

					const width: number = Buffer.byteLength(character);
					if (bytes + width > MAX_FILE_PAGE_BYTES || points >= pageLimit) {
						const truncatedBy: "bytes" | "budget" = points >= pageLimit ? "budget" : "bytes";
						// 已有完整行时把下一行留给下页，避免把普通行拆为多个片段
						if (lines.length > 0) {
							return { status: "ok", path: actual, lines, nextLine: line, truncatedBy };
						}

						lines.push({ line, text, startColumn: from, endColumn: column - 1 });
						return { status: "ok", path: actual, lines, nextLine: line, nextColumn: column, truncatedBy };
					}

					text += character;
					column++;
					points++;
					bytes += width;
				}

				if (part.continued === true) {
					continue;
				}

				if (from > 1 && column <= from) {
					return { status: "invalid_input", message: "起始列已超出该行的文本范围。" };
				}

				lines.push(from === 1 ? { line, text } : { line, text, startColumn: from, endColumn: column - 1 });
				column = 1;
				text = "";
				bytes++;
				points++;
			}
		} catch (error) {
			if (error instanceof BinaryFileError) {
				return { status: "binary", path: actual, fileType: error.fileType, message: error.message };
			}

			throw error;
		}

		return { status: "ok", path: actual, lines };
	}

	/**
	 * 文件版本覆盖同一已核验句柄的完整原始字节，不能将解码后的显示页冒充完整版本
	 * @param actual 已解析文件名
	 * @param handle 本次读取持有的文件句柄
	 */
	async function readVersioned(actual: string, handle: ITextFileReader): Promise<TReadFileResult> {
		const hash: Hash = createHash("sha256");
		let offset: number = 0;
		let ended: boolean = false;
		/**
		 * 对真实读取过的范围计算摘要，保留 BOM 及原换行
		 * @param buffer 同一读取过程复用的字节缓冲区
		 */
		async function receive(buffer: Buffer): Promise<number> {
			const count: number = await handle.read(buffer);
			ended = count === 0;
			hash.update(buffer.subarray(0, count));
			offset += count;
			return count;
		}

		const result: TReadFileResult = await read(actual, { read: receive });
		if (result.status !== "ok") {
			return result;
		}

		// 常规源码页额外散列最多 1 MiB，避免大文件、未知长度的流拖慢有界读取
		if (handle.size !== undefined && handle.size <= 1024 * 1024 && offset < handle.size) {
			const block: Buffer = Buffer.alloc(65536);
			while (offset < handle.size) {
				signal.throwIfAborted();
				if (await receive(block) === 0) {
					break;
				}

				await setImmediate();
			}
		}

		signal.throwIfAborted();
		return (handle.size === undefined ? ended : offset === handle.size)
			? { ...result, versionCoverage: "full", version: hash.digest("hex") }
			: { ...result, versionCoverage: "partial" };
	}

	return access.file(request.path, readVersioned);
}

type TMatch = TSearchPage["matches"][number];
type TFindRequest = Parameters<NonNullable<IFileBackend["findFiles"]>>[0];
type TSearchRequest = Parameters<IFileBackend["searchFiles"]>[0];

interface IQueryResult {
	/** 两类查询共用的来源、跳过与续页信息 */
	page: IFileQueryPage;
	/** 仅需路径时的返回项 */
	files: string[];
	/** 需要命中行时的返回项 */
	matches: TMatch[];
}

/**
 * 对长行仅返回命中附近片段，按原始码点列支持 readFile 回查
 * @param line 原始命中或上下文
 * @param position 需要保留的命中偏移量
 */
function excerpt(line: TReadLine, position: number = 0): TReadLine {
	if (line.text.length <= 256) {
		return line;
	}

	const start: number = Math.max(0, position - 64);
	let startColumn: number = 1;
	let text: string = "";
	let offset: number = 0;
	let count: number = 0;
	for (const point of line.text) {
		if (offset < start) {
			startColumn++;
		} else if (count < 256) {
			text += point;
			count++;
		} else {
			break;
		}

		offset += point.length;
	}

	return { line: line.line, text, startColumn, endColumn: startColumn + count - 1 };
}

/**
 * 搜索一个候选文件，命中后仅多读指定行数的后文
 * @param access 平台文件访问
 * @param path 候选的文件路径
 * @param request 原始搜索条件
 * @param after 此文件内已返回的最后一行
 * @param limit 最多收集的匹配数量
 * @param signal 读取取消信号
 * @param skipped 当前页的跳过统计
 */
async function searchFile(
	access: IFileAccess, path: string, request: ISearchFilesInput, after: number, limit: number, signal: AbortSignal,
	skipped: TSkipped,
): Promise<TMatch[]> {
	const context: number = request.mode === "files" ? 0 : request.contextLines ?? 0;

	/**
	 * 搜索在同一已核验句柄上读取的文本
	 * @param actual 打开的实际文件
	 * @param handle 真实对象句柄
	 */
	async function search(actual: string, handle: ITextFileReader): Promise<TMatch[]> {
		const matches: TMatch[] = [];
		const previous: TReadLine[] = [];
		for await (const line of textLines(handle, signal, skipped)) {
			signal.throwIfAborted();
			const short: TReadLine = context > 0 ? excerpt(line) : line;
			if (context > 0 && (previous.at(-1)?.line ?? 0) !== line.line - 1) {
				previous.length = 0;
			}

			for (let i: number = matches.length - 1; i >= 0; i--) {
				const match: TMatch | undefined = matches[i];
				if (match === undefined || line.line - match.line > context) {
					break;
				}

				match.after?.push(short);
			}

			const index: number = line.line > after ? line.text.indexOf(request.query) : -1;
			if (index >= 0 && matches.length < limit) {
				if (request.mode === "files") {
					return [{ path: actual, line: line.line, text: "" }];
				}

				matches.push({ path: actual, ...excerpt(line, index),
					...(context > 0 ? { before: [...previous], after: [] } : {}) });
			}

			if (context > 0) {
				previous.push(short);
				if (previous.length > context) {
					previous.shift();
				}
			}

			const last: TMatch | undefined = matches.at(-1);
			if (matches.length === limit && last !== undefined && line.line >= last.line + context) {
				break;
			}
		}

		return matches;
	}

	try {
		return await access.file(path, search);
	} catch (error) {
		signal.throwIfAborted();
		skip(skipped, error instanceof BinaryFileError ? "binary" : "unreadable");
		return [];
	}
}

/**
 * 复用已核验文件的列表、读取和搜索协议
 * @param access 平台路径与文件访问实现
 */
export function createFileBackend(access: IFileAccess): Required<IFileBackend> {
	/**
	 * 在平台核验后对实际目录排序
	 * @param path 候选目录
	 * @param signal 读取期间的取消信号
	 */
	async function directory(path: string, signal: AbortSignal): Promise<IDirectoryContents> {
		const contents: IDirectoryContents = await access.directory(path, signal);
		contents.children.sort(byName);
		return contents;
	}

	/**
	 * 枚举普通文件，跳过不跟随的链接或不可访问的分支
	 * @param root 范围内的候选目录
	 * @param signal 搜索取消信号
	 * @param skipped 当前页跳过的对象
	 */
	async function* filesBelow(
		root: IDirectoryContents, signal: AbortSignal, skipped: TSkipped,
	): AsyncGenerator<string> {
		for (const entry of root.children) {
			signal.throwIfAborted();
			const path: string = access.join(root.path, entry.name);
			if (entry.name.toLowerCase() === ".git") {
				skip(skipped, "unsupported");
			} else if (entry.isFile()) {
				yield path;
			} else if (entry.isDirectory()) {
				let children: IDirectoryContents;
				try {
					children = await directory(path, signal);
				} catch {
					signal.throwIfAborted();
					skip(skipped, "unreadable");
					continue;
				}

				yield* filesBelow(children, signal, skipped);
			} else {
				skip(skipped, "unsupported");
			}
		}
	}

	/**
	 * Git 候选使用文件选择器的排序，普通目录按分量深度优先
	 * @param contents 实际打开的根
	 * @param git 可用的 Git 工作树
	 * @param signal 本次查询的取消信号
	 * @param skipped 当前页跳过的对象
	 */
	async function* candidates(
		contents: IDirectoryContents, git: IGitWorktree | undefined, signal: AbortSignal, skipped: TSkipped,
	): AsyncGenerator<string> {
		if (git === undefined) {
			yield* filesBelow(contents, signal, skipped);
			return;
		}

		for (const path of await gitReferencePaths(contents.path, signal, git.git)) {
			signal.throwIfAborted();
			yield access.join(contents.path, path);
		}
	}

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
			return access.failure(error);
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

			const path: string = access.join(contents.path, child.name);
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
	 * @param pageLimit 当前模型可接收的最大码点数
	 */
	async function readFile(
		request: Parameters<IFileBackend["readFile"]>[0], signal: AbortSignal, pageLimit: number = MAX_FILE_PAGE_BYTES,
	): Promise<TReadFileResult> {
		try {
			return await readPage(access, request, signal, Math.max(1, pageLimit));
		} catch (error) {
			signal.throwIfAborted();
			return access.failure(error);
		}
	}

	/**
	 * 路径与内容查询使用相同的候选、过滤条件和分页规则
	 * @param request 已解析的目录、过滤和输出条件
	 * @param signal 本次搜索的取消信号
	 */
	async function queryFiles(
		request: TFindRequest | TSearchRequest, signal: AbortSignal,
	): Promise<IQueryResult | IExecutionFailure> {
		const search: TSearchRequest | undefined = "query" in request ? request : undefined;
		const names: boolean = search === undefined || search.mode === "files";
		const limit: number = request.limit ?? (search === undefined ? 50 : 20);
		const contents: IDirectoryContents = await directory(request.path, signal);
		const git: IGitWorktree | undefined = access.resolvePath === undefined ? undefined
			: await findGitWorktree(contents.path, signal);
		const scope: string = cursorScope(contents.path, JSON.stringify([
			git?.root, search?.query, request.glob, search?.mode ?? "lines", search?.contextLines ?? 0,
		]));
		let cursor: ICursor | undefined;
		try {
			cursor = readCursor(request.cursor, scope);
		} catch {
			return { status: "invalid_input", message: "续读游标与当前搜索范围、过滤或输出条件不匹配。" };
		}

		const skipped: TSkipped = {};
		const page: IFileQueryPage = { status: "ok", directory: contents.path,
			source: git === undefined ? "directory" : "git", skipped };
		const files: string[] = [];
		const matches: TMatch[] = [];
		let used: number = 0;
		let last: ICursor | undefined;
		outer: for await (const path of candidates(contents, git, signal, skipped)) {
			const relative: string = access.relative(contents.path, path).replaceAll(access.separator, "/");
			const key: string = git !== undefined ? relative : relative.replaceAll("/", "\u0000");
			if (cursor !== undefined && (key < cursor.key || (names && key === cursor.key))) {
				continue;
			}

			if (request.glob !== undefined && !posix.matchesGlob(relative, request.glob)) {
				skip(skipped, "filtered");
				continue;
			}

			// Git 索引可能仍含已删除的路径、子模块或链接，不能把它们作为可读文件交回
			if (git !== undefined && search === undefined && access.resolvePath !== undefined) {
				const actual: TResolvedPath = await access.resolvePath({
					workspaceRoot: request.workspaceRoot, path, type: "file",
				}, signal);
				signal.throwIfAborted();
				if (actual.status !== "resolved" || access.relative(path, actual.path) !== "") {
					skip(skipped, "unreadable");
					continue;
				}
			}

			const line: number = cursor?.key === key ? cursor.line ?? 0 : 0;
			const hits: TMatch[] = search === undefined ? [{ path, line: 1, text: "" }]
				: await searchFile(access, path, search, line, limit + 1 - matches.length, signal, skipped);
			for (const hit of hits) {
				const size: number = Buffer.byteLength(JSON.stringify(names ? hit.path : hit));
				const full: boolean = files.length + matches.length === limit;
				if (last !== undefined && (full || used + size > MAX_FILE_PAGE_BYTES)) {
					page.truncatedBy = full ? "limit" : "bytes";
					page.nextCursor = pageCursor(last);
					break outer;
				}

				if (names) {
					files.push(hit.path);
				} else {
					matches.push(hit);
					for (const part of [hit, ...hit.before ?? [], ...hit.after ?? []]) {
						if (part.startColumn !== undefined) {
							page.clipped = true;
						}
					}
				}

				used += size;
				last = { scope, key, ...(names ? {} : { line: hit.line }) };
			}
		}

		return { page, files, matches };
	}

	/**
	 * 仅枚举匹配的文件路径
	 * @param request 已解析目录和分页条件
	 * @param signal 本次枚举的取消信号
	 */
	async function findFiles(request: TFindRequest, signal: AbortSignal): Promise<TFindFilesResult> {
		try {
			const result: IQueryResult | IExecutionFailure = await queryFiles(request, signal);
			return "page" in result ? { ...result.page, files: result.files } : result;
		} catch (error) {
			signal.throwIfAborted();
			return access.failure(error);
		}
	}

	/**
	 * 按字面量查找目录下的文本，用文件排序键与行号继续查询
	 * @param request 已解析目录、关键词和续读位置
	 * @param signal 本次搜索的取消信号
	 */
	async function searchFiles(request: TSearchRequest, signal: AbortSignal): Promise<TSearchFilesResult> {
		try {
			const result: IQueryResult | IExecutionFailure = await queryFiles(request, signal);
			return "page" in result ? { ...result.page, matches: result.matches,
				...(request.mode === "files" ? { files: result.files } : {}) } : result;
		} catch (error) {
			signal.throwIfAborted();
			return access.failure(error);
		}
	}

	return { listFiles, findFiles, readFile, searchFiles, supportsGit: access.resolvePath !== undefined,
		preparePatch: access.preparePatch };
}
