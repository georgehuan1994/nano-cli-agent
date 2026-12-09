import { z } from "zod";

import { applyTextPatch, parseTextPatch, type TTextPatch } from "../../agent/execution/windows/patchText.js";

export interface IMockDirectory {
	/** 文件名对应正文，目录名对应下一级目录 */
	[name: string]: string | IMockDirectory;
}

export interface IWorkspaceOperation {
	/** 成功完成的工作区操作种类 */
	kind: "list" | "read" | "search" | "patch" | "test";
	/** 相对于模拟项目根目录的路径，根目录用 . 表示 */
	path: string;
	/** 需要匹配时记录字面查询、补丁结果或测试命令 */
	value?: string | undefined;
}

export interface IWorkspaceResult {
	/** 在模拟目录树上实际完成的操作及其规范路径 */
	operation: IWorkspaceOperation;
	/** 交给模型的命令输出 */
	output: string;
}

export interface IResolvedEntry {
	/** 走到目标后得到的文件内容或子目录 */
	node: string | IMockDirectory;
	/** 消除多余路径段后的工作区相对路径 */
	path: string;
}

export interface IMockMatch {
	/** 命中文件相对路径 */
	path: string;
	/** 从 1 开始的命中行号 */
	line: number;
	/** 原始行文本 */
	text: string;
}

const entryName: z.ZodString = z.string().min(1).regex(/^(?!\.{1,2}$)[^:/\\\0]+$/u);

/** 按层校验目录树，每个键只表示一个文件或目录名 */
export function directorySchema(): z.ZodType<IMockDirectory> {
	return z.record(entryName, z.union([z.string(), z.lazy(directorySchema)]));
}

/**
 * 从用例工作区根目录逐级查找文件或目录
 * @param root 模拟项目的目录树
 * @param path 工具请求的项目相对路径
 */
export function lookup(root: IMockDirectory, path: string): IResolvedEntry {
	const parts: string[] = path.replaceAll("\\", "/").split("/");
	if (path === "" || parts[0] === "" || /^[a-z]:/iu.test(path)) {
		throw new Error(`EINVAL：需要项目相对路径：${path}`);
	}

	const parents: IMockDirectory[] = [];
	const names: string[] = [];
	let node: string | IMockDirectory = root;
	for (const part of parts) {
		if (typeof node === "string") {
			throw new Error(`ENOTDIR：路径经过文件：${path}`);
		}

		if (part === "" || part === ".") {
			continue;
		}

		// 逐级解析 ..，避免将 missing/../file 误当成存在的文件
		if (part === "..") {
			const parent: IMockDirectory | undefined = parents.pop();
			if (parent === undefined) {
				throw new Error(`EACCES：路径超出项目根目录：${path}`);
			}

			node = parent;
			names.pop();
			continue;
		}

		const child: string | IMockDirectory | undefined = Object.hasOwn(node, part) ? node[part] : undefined;
		if (child === undefined) {
			throw new Error(`ENOENT：文件或目录不存在：${path}`);
		}

		parents.push(node);
		names.push(part);
		node = child;
	}

	return { node, path: names.length === 0 ? "." : names.join("/") };
}

/**
 * 根据操作读取模拟文件或列出目录的直接子项
 * @param root 模拟项目的目录树
 * @param requested 需要完成的操作和目标路径
 */
export function readWorkspace(root: IMockDirectory, requested: IWorkspaceOperation): IWorkspaceResult {
	const { node, path }: IResolvedEntry = lookup(root, requested.path);
	const operation: IWorkspaceOperation = { kind: requested.kind, path };
	if (operation.kind === "read") {
		if (typeof node !== "string") {
			throw new Error(`EISDIR：路径是目录：${path}`);
		}

		return { operation, output: node };
	}

	if (typeof node === "string") {
		throw new Error(`ENOTDIR：路径是文件：${path}`);
	}

	const entries: string[] = [];
	for (const [childName, child] of Object.entries(node)) {
		entries.push(typeof child === "string" ? childName : `${childName}/`);
	}

	return { operation, output: entries.join("\n") };
}

/**
 * 在模拟目录内按字面量递归查找匹配的行
 * @param directory 查询范围对应的目录对象
 * @param path 此目录规范的相对路径
 * @param query 区分大小写的字面文本
 */
export function searchWorkspace(directory: IMockDirectory, path: string, query: string): IMockMatch[] {
	const matches: IMockMatch[] = [];
	for (const [name, value] of Object.entries(directory)) {
		const current: string = path === "." ? name : `${path}/${name}`;
		if (typeof value !== "string") {
			matches.push(...searchWorkspace(value, current, query));
			continue;
		}

		for (const [index, text] of value.split(/\r?\n/u).entries()) {
			if (text.includes(query)) {
				matches.push({ path: current, line: index + 1, text });
			}
		}
	}

	return matches;
}

interface IFileSlot {
	/** 保留路径所在的父目录 */
	parent: IMockDirectory;
	/** 父目录中的最后一段名称 */
	name: string;
	/** 规范化的工作区相对路径 */
	path: string;
	/** 原有内容，缺少该文件时为空 */
	value: string | undefined;
}

/**
 * 核验文件路径父级，并取得后续可在内存中更新的位置
 * @param root 当前用例的根目录
 * @param requested 补丁头中的原始路径
 */
function fileSlot(root: IMockDirectory, requested: string): IFileSlot {
	const path: string = requested.replaceAll("\\", "/");
	const separator: number = path.lastIndexOf("/");
	const name: string = entryName.parse(path.slice(separator + 1));
	const { node, path: parentPath }: IResolvedEntry = lookup(root, separator < 0 ? "." : path.slice(0, separator));
	if (typeof node === "string") {
		throw new Error(`ENOTDIR：路径经过文件：${requested}`);
	}

	const value: string | IMockDirectory | undefined = Object.hasOwn(node, name) ? node[name] : undefined;
	if (value !== undefined && typeof value !== "string") {
		throw new Error(`EISDIR：路径是目录：${requested}`);
	}

	return { parent: node, name, path: parentPath === "." ? name : `${parentPath}/${name}`, value };
}

/**
 * 核对预期补丁目标的父目录并返回规范路径
 * @param root 用例给出的初始工作区
 * @param path 评分目标中的相对文件名
 */
export function patchTarget(root: IMockDirectory, path: string): string {
	return fileSlot(root, path).path;
}

/**
 * 基于补丁类型计算写入的新正文
 * @param edit 按统一格式解析出的文件修改
 * @param original 当前的文件内容
 */
function replacement(edit: TTextPatch, original: string | undefined): string | undefined {
	if (edit.kind === "update") {
		return applyTextPatch(original ?? "", edit);
	}

	return edit.kind === "add" ? edit.text : undefined;
}

/**
 * 在同一内存目录中按生产补丁格式修改文件并记录结果
 * @param root 当前工具会话的工作区
 * @param patch 模型传入的补丁原文
 */
export function patchWorkspace(root: IMockDirectory, patch: string): IWorkspaceOperation[] {
	const operations: IWorkspaceOperation[] = [];
	for (const edit of parseTextPatch(patch)) {
		const source: IFileSlot = fileSlot(root, edit.path);
		const destination: IFileSlot = edit.kind === "update" && edit.moveTo !== undefined
			? fileSlot(root, edit.moveTo) : source;
		if (edit.kind === "add" ? source.value !== undefined : source.value === undefined) {
			throw new Error(`补丁目标状态不符：${source.path}`);
		}

		if (destination.path !== source.path && destination.value !== undefined) {
			throw new Error(`移动目标已存在：${destination.path}`);
		}

		const text: string | undefined = replacement(edit, source.value);
		if (text === undefined || destination.path !== source.path) {
			Reflect.deleteProperty(source.parent, source.name);
		}

		if (text !== undefined) {
			Object.defineProperty(destination.parent, destination.name, {
				value: text, enumerable: true, writable: true, configurable: true,
			});
		}

		operations.push({ kind: "patch", path: destination.path, ...(text === undefined ? {} : { value: text }) });
	}

	return operations;
}
