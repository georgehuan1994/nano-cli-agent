import { execFile, type ExecFileOptionsWithBufferEncoding } from "node:child_process";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";

import { MAX_FILE_PAGE_BYTES } from "../execution/files.js";
import type { ExecutionSession } from "../execution/session.js";
import type { TListFilesResult, TReadFileResult } from "../execution/types.js";
import { findWorkspaceGit, gitWorkspaceEnvironment, type ISessionWorkspace } from "./workspace.js";

/** 复用执行会话的只读文件入口 */
export type TFileReferenceFiles = Pick<ExecutionSession, "listFiles" | "readFile">;

interface IFileRange {
	/** 相对 Git 根或普通执行目录的路径 */
	readonly path: string;
	/** 请求的首行，从 1 开始 */
	readonly startLine: number;
	/** 请求的末行，包含该行 */
	readonly endLine: number;
}

export interface IFileReference extends IFileRange {
	/** 发给模型的最后一行，可能只包含前缀 */
	readonly resolvedThroughLine: number;
	/** 发给模型的摘录是否因大小上限省略了内容 */
	readonly truncated: boolean;
}

export interface IFileReferenceInput {
	/** 用户原稿和本轮的文件材料 */
	readonly input: string;
	/** 可持久化的来源与范围，不含文件正文 */
	readonly references: readonly IFileReference[];
}

export interface IFileReferencePreview {
	/** 将插入草稿的引用文本 */
	readonly reference: string;
	/** 确实存在的起始行文本 */
	readonly lines: readonly string[];
	/** 是否还有未展示的文件文本 */
	readonly truncated: boolean;
}

interface IResolvedFileReference {
	/** 要记入轮次日志的引用事实 */
	readonly reference: IFileReference;
	/** 截断后的文件原文，供本轮模型读取 */
	readonly text: string;
}

type TTextPage = Extract<TReadFileResult, { status: "ok" }>;
type TTextLine = TTextPage["lines"][number];

const execGit: typeof execFile.__promisify__ = promisify(execFile);
const maxExcerptBytes: number = 64 * 1024;
const previewLines: number = 8;
const previewLineBytes: number = 512;

/**
 * 判断文本是否可能含有需要解析的显式引用
 * @param prompt 编辑器中的原始文本
 */
export function hasFileReferences(prompt: string): boolean {
	return /(?<![\w.-])@"/u.test(prompt);
}

/**
 * 将文件路径和首尾行编码为可编辑的引用
 * @param text 文件的相对路径
 * @param end 实际预览的最后一行
 */
function previewReference(text: string, end: number): string {
	return `@${JSON.stringify(text)}:L1-L${String(end)}`;
}

/**
 * 解析明确的引用语法，普通的 @ 和邮件地址保留原样
 * @param prompt 完整的草稿
 */
function parseFileRanges(prompt: string): IFileRange[] {
	const ranges: IFileRange[] = [];
	const marker: RegExp = /(?<![\w.-])(?=@")/gu;
	const syntax: RegExp = /@(?<path>"(?:[^"\\\r\n]|\\.)+"):L(?<start>\d+)-L(?<end>\d+)(?![\w-])/uy;
	const seen: Set<string> = new Set();
	for (const match of prompt.matchAll(marker)) {
		const offset: number = match.index + match[0].length;
		if (offset < syntax.lastIndex) {
			continue;
		}

		syntax.lastIndex = offset;
		const reference: ReturnType<RegExp["exec"]> = syntax.exec(prompt);
		if (reference?.groups === undefined) {
			throw new Error("文件引用需要使用带引号的相对路径和行段，例如 @\"src/main.ts\":L1-L8。");
		}

		const { path: encoded, start, end }: Record<string, string> = reference.groups;
		let path: unknown;
		try {
			path = JSON.parse(encoded ?? "");
		} catch {
			throw new Error("文件引用的路径引号或转义无效。");
		}

		const startLine: number = Number(start);
		const endLine: number = Number(end);
		if (typeof path !== "string" || !Number.isSafeInteger(startLine) ||
			!Number.isSafeInteger(endLine) || startLine < 1 || endLine < startLine) {
			throw new Error("文件引用的路径或行段无效。");
		}

		const key: string = JSON.stringify([path, startLine, endLine]);
		if (!seen.has(key)) {
			seen.add(key);
			ranges.push({ path, startLine, endLine });
		}
	}

	return ranges;
}

/**
 * 判断路径分量能否作为普通文件引用的一部分
 * @param part 用户引用或已枚举路径中的一个分量
 */
function validPart(part: string): boolean {
	return part !== "" && part !== "." && part !== ".." && part.toLowerCase() !== ".git" && !part.includes("\0") &&
		(process.platform !== "win32" || !/[:\\]/u.test(part));
}

/**
 * 验证引用中可移植的相对路径并绑定到预期根
 * @param root 已核验的 Git 根或普通执行目录
 * @param path 用户引用或者选择器列出的路径
 */
function absoluteReference(root: string, path: string): string {
	const parts: string[] = path.split("/");
	if (!parts.every(validPart)) {
		throw new Error(`文件引用需要使用工作区内的相对路径 ${JSON.stringify(path)}。`);
	}

	return resolve(root, ...parts);
}

/**
 * 检查实际读取和预期路径一致，避免选择器引用经重定位后读取其他路径
 * @param expected 已绑定工作区内的绝对路径
 * @param actual 文件后端实际打开的路径
 */
function verifyTarget(expected: string, actual: string): void {
	if (!isAbsolute(actual) || relative(expected, actual) !== "") {
		throw new Error(`文件引用的实际路径已变化 ${JSON.stringify(expected)}。`);
	}
}

/**
 * 读取一页文本，保留丢失文件、二进制和后端失败的诊断
 * @param files 当前执行会话的文件入口
 * @param path 用于读操作的绝对路径
 * @param from 读取的首行
 * @param count 页内最多行数
 * @param signal 有效期随当前交互结束
 */
async function readTextPage(
	files: TFileReferenceFiles, path: string, from: number, count: number, signal: AbortSignal | undefined,
): Promise<TTextPage> {
	signal?.throwIfAborted();
	const page: TReadFileResult = await files.readFile({ path, startLine: from, maxLines: count },
		signal === undefined ? undefined : { abortSignal: signal });
	signal?.throwIfAborted();
	if (page.status !== "ok") {
		const reason: string = page.status === "binary" ? "二进制文件" : "无法读取文件";
		throw new Error(`${JSON.stringify(path)} · ${reason} · ${page.message}`);
	}

	verifyTarget(path, page.path);
	return page;
}

/**
 * 以 UTF-8 字节数截断文本，保留最后一个完整字符
 * @param text 原始文件文本
 * @param limit 摘录可占用的最大字节数
 */
function limitText(text: string, limit: number): string {
	const bytes: Buffer = Buffer.from(text);
	if (bytes.length <= limit) {
		return text;
	}

	let end: number = limit;
	while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) {
		end--;
	}

	return bytes.toString("utf8", 0, end);
}

/**
 * 确认完整请求范围仍存在，之后截取有限文本供模型阅读
 * @param files 当前执行会话的文件入口
 * @param root 引用路径的基准目录
 * @param range 原始的文件引用范围
 * @param signal 草稿验证的有效期
 */
async function loadReference(
	files: TFileReferenceFiles, root: string, range: IFileRange, signal: AbortSignal | undefined,
): Promise<IResolvedFileReference> {
	const { path, startLine, endLine }: IFileRange = range;
	const target: string = absoluteReference(root, path);
	const page: TTextPage = await readTextPage(files, target, startLine, endLine - startLine + 1, signal);
	const last: TTextLine | undefined = page.lines.at(-1);
	if (last !== undefined && last.line < endLine && page.nextLine !== undefined && page.nextLine <= endLine) {
		const ending: TTextPage = await readTextPage(files, target, endLine, 1, signal);
		if (ending.lines[0]?.line !== endLine) {
			throw new Error(`文件引用的末行 L${String(endLine)} 已不存在 ${JSON.stringify(path)}。`);
		}
	} else if (last?.line !== endLine) {
		throw new Error(`文件引用的行段已不存在 ${JSON.stringify(path)}。`);
	}

	const lines: string[] = [];
	let used: number = 0;
	let resolvedThroughLine: number = startLine;
	let truncated: boolean = last.line < endLine;
	for (const line of page.lines) {
		const separatorBytes: number = lines.length === 0 ? 0 : 1;
		const remaining: number = MAX_FILE_PAGE_BYTES - used - separatorBytes;
		if (remaining < 0) {
			truncated = true;
			break;
		}

		const excerpt: string = limitText(line.text, remaining);
		if (excerpt.length > 0 || line.text.length === 0) {
			lines.push(excerpt);
			used += Buffer.byteLength(excerpt) + separatorBytes;
			resolvedThroughLine = line.line;
		}

		if (excerpt.length !== line.text.length) {
			truncated = true;
			break;
		}
	}

	return { reference: { ...range, resolvedThroughLine, truncated }, text: lines.join("\n") };
}

/**
 * 从 Git 根取得已跟踪或未忽略路径，按 NUL 分割以保留文件名原样
 * @param root 已解析的 Git 工作树根
 * @param signal 关闭选择器时取消列表查询
 */
async function gitReferencePaths(root: string, signal: AbortSignal): Promise<readonly string[]> {
	const git: string | undefined = await findWorkspaceGit(root);
	signal.throwIfAborted();
	if (git === undefined) {
		throw new Error("PATH 上找不到工作区以外的 Git。");
	}

	const options: ExecFileOptionsWithBufferEncoding = {
		cwd: root, env: gitWorkspaceEnvironment(), signal, windowsHide: true, timeout: 10_000,
		maxBuffer: 16 * 1024 * 1024, encoding: "buffer",
	};
	const stdout: Buffer = (await execGit(git, [
		"--no-optional-locks", "-c", "core.fsmonitor=false", "ls-files", "-z", "--cached", "--others", "--exclude-standard",
	], options)).stdout;
	const paths: Set<string> = new Set();
	const decoder: TextDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
	for (let start: number = 0; start < stdout.length;) {
		const end: number = stdout.indexOf(0, start);
		if (end < 0) {
			throw new Error("Git 文件列表没有完整结束。");
		}

		try {
			const path: string = decoder.decode(stdout.subarray(start, end));
			if (path.split("/").every(validPart)) {
				paths.add(path);
			}
		} catch {
			// 非 UTF-8 文件名无法用草稿字符串无歧义地引用
		}

		start = end + 1;
	}

	return [...paths].sort();
}

/**
 * 按既有目录页遍历普通工作区，不沿符号链接继续枚举
 * @param root 已解析的执行目录
 * @param files 当前执行会话的文件入口
 * @param signal 关闭选择器时停止枚举
 */
async function directoryReferencePaths(
	root: string, files: TFileReferenceFiles, signal: AbortSignal,
): Promise<readonly string[]> {
	const directories: string[] = [root];
	const paths: string[] = [];
	for (const directory of directories) {
		let cursor: string | undefined;
		do {
			signal.throwIfAborted();
			const result: TListFilesResult = await files.listFiles(
				{ directory, cursor, limit: 100 }, { abortSignal: signal },
			);
			signal.throwIfAborted();
			if (result.status !== "ok") {
				if (directory === root) {
					throw new Error(result.message);
				}

				break;
			}

			verifyTarget(directory, result.directory);
			for (const entry of result.entries) {
				const path: string = relative(root, entry.path).split(sep).join("/");
				if (!path.split("/").every(validPart) || relative(resolve(root, path), entry.path) !== "") {
					continue;
				}

				if (entry.type === "directory") {
					directories.push(entry.path);
				} else if (entry.type === "file") {
					paths.push(path);
				}
			}

			cursor = result.nextCursor;
		} while (cursor !== undefined);
	}

	return paths.sort();
}

/**
 * 只列出路径，直到用户选定文件才读取预览
 * @param workspace 已解析的会话工作区
 * @param files 当前执行会话的文件入口
 * @param signal 关闭选择器后不再使用结果
 */
export function listFileReferencePaths(
	workspace: ISessionWorkspace, files: TFileReferenceFiles, signal: AbortSignal,
): Promise<readonly string[]> {
	return workspace.gitRoot === undefined ? directoryReferencePaths(workspace.executionRoot, files, signal)
		: gitReferencePaths(workspace.gitRoot, signal);
}

/**
 * 为选中的文件读取有限的开头文本
 * @param path 选择的工作区相对路径
 * @param workspace 已解析的会话工作区
 * @param files 当前执行会话的文件入口
 * @param signal 关闭选择器后不再使用结果
 */
export async function previewFileReference(
	path: string, workspace: ISessionWorkspace, files: TFileReferenceFiles, signal: AbortSignal,
): Promise<IFileReferencePreview> {
	const target: string = absoluteReference(workspace.gitRoot ?? workspace.executionRoot, path);
	const page: TTextPage = await readTextPage(files, target, 1, previewLines, signal);
	const last: TTextLine | undefined = page.lines.at(-1);
	if (last === undefined) {
		throw new Error(`文件没有可引用的文本行 ${JSON.stringify(path)}。`);
	}

	const lines: string[] = [];
	let truncated: boolean = page.nextLine !== undefined;
	for (const line of page.lines) {
		const preview: string = limitText(line.text, previewLineBytes);
		truncated ||= preview.length !== line.text.length;
		lines.push(`${String(line.line)}  ${preview}${preview.length === line.text.length ? "" : "…"}`);
	}

	return { reference: previewReference(path, last.line), lines, truncated };
}

/**
 * 发送前读取引用的当前内容，将原稿、有限摘录和来源交给会话
 * @param prompt 完整原稿
 * @param workspace 决定相对路径基准的会话工作区
 * @param files 当前执行会话的文件入口
 * @param signal 草稿被修改时停止解析
 */
export async function prepareFileReferences(
	prompt: string, workspace: ISessionWorkspace, files: TFileReferenceFiles, signal?: AbortSignal,
): Promise<IFileReferenceInput | undefined> {
	const ranges: IFileRange[] = parseFileRanges(prompt);
	if (ranges.length === 0) {
		return undefined;
	}

	const root: string = workspace.gitRoot ?? workspace.executionRoot;
	const references: IFileReference[] = [];
	const excerpts: string[] = [];
	let used: number = 0;
	for (const range of ranges) {
		const { reference, text }: IResolvedFileReference = await loadReference(files, root, range, signal);
		const excerpt: string = JSON.stringify({ ...reference, text });
		used += Buffer.byteLength(excerpt) + 1;
		if (used > maxExcerptBytes) {
			throw new Error("文件引用超出 64 KiB 摘录预算，请缩小行段或移除引用。");
		}

		references.push(reference);
		excerpts.push(excerpt);
	}

	return {
		input: `${prompt}\n\nFile references (source material):\n${excerpts.join("\n")}`,
		references,
	};
}
