import { isAbsolute, relative, resolve, sep } from "node:path";

import { MAX_FILE_PAGE_BYTES } from "../execution/files.js";
import type { ExecutionSession } from "../execution/session.js";
import type { TReadFileResult } from "../execution/types.js";
import { validPart } from "./fileCandidates.js";
import { limitText, readTextPage } from "./fileReferences.js";
import type { ISessionWorkspace } from "./workspace.js";

export interface IFilePreview {
	/** 已核验的 Git 工作树根或普通执行根 */
	readonly root: string;
	/** 实际文件相对根目录的路径，统一使用正斜杠 */
	readonly path: string;
	/** 当前可查找的文本，从第一行开始，换行统一为 LF */
	readonly text: string;
	/** 达到行数或 UTF-8 字节预算时仍有未载入的内容 */
	readonly truncated: boolean;
}

const previewLines: number = 512;

/**
 * 将链接或审阅路径绑定到已核验的工作区，普通文件工具可读的外部路径不能用于预览
 * @param root 会话对应的真实项目根
 * @param path 已由链接入口解码的路径或工作树原始文件名
 */
function previewTarget(root: string, path: string): string {
	const portable: string = path.split(sep).join("/");
	// Windows 根相对和盘符相对路径会依赖进程当前盘符或目录
	const ambiguous: boolean = sep === "\\" && /^(?:\/|[a-z]:(?!\/))/iu.test(portable);
	if (ambiguous || portable.split("/").includes("..") || /\p{Cc}/u.test(path)) {
		throw new Error("预览路径无效，请选择工作区内的文件。");
	}

	const target: string = resolve(root, path);
	const local: string = relative(root, target);
	if (isAbsolute(local) || !local.split(sep).every(validPart)) {
		throw new Error("仅可预览工作区内的普通文件，不能越界或访问 Git 元数据。");
	}

	return target;
}

/**
 * 仅取执行后端核验的一页正文，不生成工具事件、会话引用或补丁写入依据
 * @param path 对话链接或工作树审阅选中的路径
 * @param workspace 本次请求绑定的工作区
 * @param files 执行会话的只读入口
 * @param signal 关闭阅读器或更换目标时失效
 */
export async function readFilePreview(
	path: string, workspace: ISessionWorkspace, files: Pick<ExecutionSession, "readFile">, signal: AbortSignal,
): Promise<IFilePreview> {
	signal.throwIfAborted();
	const root: string = workspace.gitRoot ?? workspace.executionRoot;
	const target: string = previewTarget(root, path);
	const page: Extract<TReadFileResult, { status: "ok" }> = await readTextPage(files, target, 1, previewLines, signal);
	const lines: string[] = [];
	for (const line of page.lines) {
		lines.push(line.text);
	}

	// 连续空行也占用换行字节，展示前按最终正文复核预算
	const content: string = lines.join("\n");
	const text: string = limitText(content, MAX_FILE_PAGE_BYTES);
	return {
		root, path: relative(root, page.path).split(sep).join("/"), text,
		truncated: page.nextLine !== undefined || page.nextColumn !== undefined || text !== content,
	};
}
