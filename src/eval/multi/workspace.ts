import { z } from "zod";

export interface IMockDirectory {
	/** 文件名对应正文，目录名对应下一级目录 */
	readonly [name: string]: string | IMockDirectory;
}

const entryName: z.ZodString = z.string().min(1).regex(/^(?!\.{1,2}$)[^/\\\0]+$/u);

/** 按层校验目录树，每个键只表示一个文件或目录名 */
export function directorySchema(): z.ZodType<IMockDirectory> {
	return z.record(entryName, z.union([z.string(), z.lazy(directorySchema)]));
}

/**
 * 从用例工作区根目录逐级查找文件或目录
 * @param root 模拟项目的目录树
 * @param path 工具请求的项目相对路径
 */
function lookup(root: IMockDirectory, path: string): string | IMockDirectory {
	const parts: string[] = path.replaceAll("\\", "/").split("/");
	if (path === "" || parts[0] === "" || /^[a-z]:/iu.test(path)) {
		throw new Error(`EINVAL：需要项目相对路径：${path}`);
	}

	const parents: IMockDirectory[] = [];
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
			continue;
		}

		const child: string | IMockDirectory | undefined = Object.hasOwn(node, part) ? node[part] : undefined;
		if (child === undefined) {
			throw new Error(`ENOENT：文件或目录不存在：${path}`);
		}

		parents.push(node);
		node = child;
	}

	return node;
}

/**
 * 根据操作读取模拟文件或列出目录的直接子项
 * @param root 模拟项目的目录树
 * @param name 用来读取路径的工具名
 * @param path 工具请求的项目相对路径
 */
export function readWorkspace(root: IMockDirectory, name: "readFile" | "listFiles", path: string): string {
	const node: string | IMockDirectory = lookup(root, path);
	if (name === "readFile") {
		if (typeof node !== "string") {
			throw new Error(`EISDIR：路径是目录：${path}`);
		}

		return node;
	}

	if (typeof node === "string") {
		throw new Error(`ENOTDIR：路径是文件：${path}`);
	}

	const entries: string[] = [];
	for (const [childName, child] of Object.entries(node)) {
		entries.push(typeof child === "string" ? childName : `${childName}/`);
	}

	return entries.join("\n");
}

/**
 * 在同一目录树上模拟简单的 ls 和 cat 调用
 * @param root 模拟项目的目录树
 * @param command 模型传入的命令及可选路径
 */
export function mockShell(root: IMockDirectory, command: string): string {
	const [name, path, ...extra]: string[] = command.trim().split(/\s+/u);
	if (extra.length === 0 && path?.startsWith("-") !== true) {
		if (name === "ls") {
			return readWorkspace(root, "listFiles", path ?? ".");
		}

		if (name === "cat" && path !== undefined) {
			return readWorkspace(root, "readFile", path);
		}
	}

	throw new Error("模拟 shell 仅支持 ls [目录] 和 cat 文件");
}
