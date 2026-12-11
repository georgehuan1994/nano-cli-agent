import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";

import { gitWorkspaceEnvironment, type ISessionWorkspace, readSessionWorkspace } from "./workspace.js";

export interface IWorktreeChange {
	/** Git 工作树内的新路径，重命名时使用目标路径 */
	readonly path: string;
	/** Git 重命名或复制的源路径 */
	readonly originalPath?: string;
	/** 索引中的 porcelain 状态字符 */
	readonly index: string;
	/** 工作树中的 porcelain 状态字符 */
	readonly worktree: string;
}

export interface IWorktreeReview {
	/** 审阅所用的项目根目录 */
	readonly root: string;
	/** 当前项目是否有可查询的工作树 */
	readonly hasGit: boolean;
	/** 来自 Git 状态输出的原始路径和状态 */
	readonly changes: readonly IWorktreeChange[];
}

const execGit: typeof execFile.__promisify__ = promisify(execFile);

/**
 * 解析 NUL 分隔的 Git 状态，保留含空格和换行的路径
 * @param root Git 工作树的真实根目录
 * @param output Git porcelain v1 的原始 UTF-8 输出
 */
export function parseWorktreeChanges(root: string, output: string): IWorktreeChange[] {
	if (output !== "" && !output.endsWith("\0")) {
		throw new Error("Git 工作树状态没有完整结束。");
	}

	const entries: readonly string[] = output.split("\0");
	const changes: IWorktreeChange[] = [];
	for (let position: number = 0; position < entries.length - 1; position++) {
		const entry: string = entries[position] ?? "";
		const index: string = entry.slice(0, 1);
		const worktree: string = entry.slice(1, 2);
		const path: string = entry.slice(3);
		if (entry[2] !== " " || path === "") {
			throw new Error("Git 返回了无法识别的工作树状态。");
		}

		const renamed: boolean = /[RC]/u.test(index + worktree);
		const original: string | undefined = renamed ? entries[++position] : undefined;
		if (renamed && (original === undefined || original === "")) {
			throw new Error("Git 工作树状态缺少重命名或复制的源路径。");
		}

		changes.push({
			path: resolve(root, path), index, worktree,
			...(original === undefined ? {} : { originalPath: resolve(root, original) }),
		});
	}

	return changes;
}

/**
 * 在完整 Git 工作树查询变更，不持有索引锁或执行 fsmonitor 钩子
 * @param executionRoot 启动时解析的执行目录，可以位于工作树子目录
 */
export async function readWorktreeReview(executionRoot: string): Promise<IWorktreeReview> {
	const workspace: ISessionWorkspace = await readSessionWorkspace(executionRoot);
	if (workspace.gitRoot === undefined) {
		return { root: workspace.executionRoot, hasGit: false, changes: [] };
	}

	const root: string = workspace.gitRoot;
	const { stdout }: {
		/** 保留 Git 状态记录间的 NUL 分隔符 */
		stdout: string;
	} = await execGit("git", [
		"--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v1", "-z",
		"--untracked-files=all", "--ignore-submodules=none", "--renames",
	], { cwd: root, env: gitWorkspaceEnvironment(), windowsHide: true, timeout: 5_000, maxBuffer: 8 * 1024 * 1024 });
	return { root, hasGit: true, changes: parseWorktreeChanges(root, stdout) };
}
