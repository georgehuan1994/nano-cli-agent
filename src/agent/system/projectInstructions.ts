import type { Stats } from "node:fs";
import { lstat, readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";

export interface IProjectInstructions {
	/** 生效的根级 AGENTS.md 的绝对路径 */
	readonly path: string;
	/** 本轮开始时读取的 UTF-8 原文 */
	readonly text: string;
}

/**
 * 检查路径，只有缺失时才返回空值
 * @param path 指令或工作树标记的绝对路径
 * @param followLinks 是否跟随工作树元数据链接
 */
async function findEntry(path: string, followLinks: boolean = false): Promise<Stats | undefined> {
	try {
		return await (followLinks ? stat(path) : lstat(path));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return undefined;
		}

		throw new Error(`无法检查路径 ${path}。`, { cause: error });
	}
}

/**
 * 从执行根向上查找最近的 Git 工作树，普通目录仍使用执行根
 * @param executionRoot 执行会话固定的绝对真实路径
 * @param signal 等待发现期间可取消的信号
 */
async function findInstructionsRoot(executionRoot: string, signal?: AbortSignal): Promise<string> {
	let directory: string = executionRoot;
	for (;;) {
		signal?.throwIfAborted();
		const marker: Stats | undefined = await findEntry(join(directory, ".git"), true);
		// 独立检出使用目录，链接的 worktree 和子模块使用文件
		if (marker?.isDirectory() === true || marker?.isFile() === true) {
			return directory;
		}

		const parent: string = dirname(directory);
		if (parent === directory) {
			return executionRoot;
		}

		directory = parent;
	}
}

/**
 * 定位根级 AGENTS.md，缺失时返回空值，路径不可访问时报告错误
 * @param executionRoot 执行会话固定的绝对真实路径
 * @param signal 等待发现期间可取消的信号
 */
export async function findProjectInstructionsPath(
	executionRoot: string, signal?: AbortSignal,
): Promise<string | undefined> {
	const root: string = await findInstructionsRoot(executionRoot, signal);
	signal?.throwIfAborted();
	const path: string = join(root, "AGENTS.md");
	const entry: Stats | undefined = await findEntry(path);
	signal?.throwIfAborted();
	if (entry === undefined) {
		return undefined;
	}

	// 规则会自动交给模型，只读取普通文件，避免沿符号链接上传其他文件
	if (!entry.isFile()) {
		throw new Error(`项目规则 ${path} 必须是普通文件。`);
	}

	return path;
}

/**
 * 读取并冻结本轮规则，读取失败时带上路径供界面显示
 * @param executionRoot 执行会话固定的绝对真实路径
 * @param signal 本轮取消时中止读取的信号
 */
export async function readProjectInstructions(
	executionRoot: string, signal?: AbortSignal,
): Promise<IProjectInstructions | undefined> {
	const path: string | undefined = await findProjectInstructionsPath(executionRoot, signal);
	if (path === undefined) {
		return undefined;
	}

	try {
		const text: string = await readFile(path, {
			encoding: "utf8", ...(signal === undefined ? {} : { signal }),
		});
		signal?.throwIfAborted();
		return Object.freeze({ path, text });
	} catch (error) {
		signal?.throwIfAborted();
		throw new Error(`无法读取项目规则 ${path}。`, { cause: error });
	}
}
