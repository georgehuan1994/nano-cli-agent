import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
import { delimiter, isAbsolute, join, relative, sep } from "node:path";
import { promisify } from "node:util";

import { localChildEnvironment } from "../localEnvironment.js";
import { findProjectRoot } from "../system/projectInstructions.js";

export interface ISessionWorkspace {
	/** CLI 固定的执行目录，使用真实绝对路径 */
	readonly executionRoot: string;
	/** 当前 Git 工作树的真实根路径，普通目录时省略 */
	readonly gitRoot?: string | undefined;
	/** 发现工作区时的分支名，分离 HEAD 时省略 */
	readonly branch?: string | undefined;
	/** 发现工作区时的 Git 提交，尚无提交时省略 */
	readonly head?: string | undefined;
}

const execGit: typeof execFile.__promisify__ = promisify(execFile);

/** 让查询以当前工作树为准，忽略父进程传入的 Git 路径和配置 */
export function gitWorkspaceEnvironment(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = localChildEnvironment();
	for (const key of Object.keys(env)) {
		if (key.toUpperCase().startsWith("GIT_")) {
			env[key] = undefined;
		}
	}

	// 只读查询缺少 Git 对象时明确失败，禁止远程懒加载及凭据询问
	env["GIT_NO_LAZY_FETCH"] = "1";
	env["GIT_ALLOW_PROTOCOL"] = "";
	env["GIT_TERMINAL_PROMPT"] = "0";
	return env;
}

/**
 * 以 PATH 的绝对目录定位 Git，跳过当前工作区中甚至通过链接暴露的程序
 * @param root 已解析的工作区或 Git 根目录
 * @param env 用户进程环境
 */
export async function findWorkspaceGit(
	root: string, env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
	let worktree: string;
	try {
		// 从子目录启动时也排除工作树上层目录中的程序
		worktree = await findProjectRoot(root);
	} catch {
		return undefined;
	}

	/**
	 * 找到平台保留任意大小写的 PATH 键
	 * @param key 环境变量的原始名称
	 */
	function isPathKey(key: string): boolean {
		return process.platform === "win32" ? key.toUpperCase() === "PATH" : key === "PATH";
	}

	const pathKey: string | undefined = Object.keys(env).find(isPathKey);
	const path: string = pathKey === undefined ? "" : env[pathKey] ?? "";
	const executable: string = process.platform === "win32" ? "git.exe" : "git";
	for (const entry of path.split(delimiter)) {
		const directory: string = entry.replace(/^"|"$/gu, "");
		if (!isAbsolute(directory)) {
			continue;
		}

		try {
			const candidate: string = await realpath(join(directory, executable));
			const withinWorkspace: string = relative(worktree, candidate);
			if (withinWorkspace !== ".." && !withinWorkspace.startsWith(`..${sep}`) && !isAbsolute(withinWorkspace)) {
				continue;
			}

			if ((await stat(candidate)).isFile()) {
				await access(candidate, constants.X_OK);
				return candidate;
			}
		} catch {
			// PATH 上的多余条目很常见，继续查找可实际执行的 Git
		}
	}

	return undefined;
}

/**
 * 从明确的执行根查询本地 Git 元数据
 * @param git 已定位的 Git 程序绝对路径
 * @param root 已解析的执行根
 * @param args Git 内置只读命令及参数
 * @param signal 用于取消本次 Git 查询的信号
 */
async function gitValue(
	git: string, root: string, args: readonly string[], signal?: AbortSignal,
): Promise<string | undefined> {
	try {
		const { stdout }: { stdout: string } = await execGit(git, ["--no-optional-locks", ...args], {
			cwd: root, env: gitWorkspaceEnvironment(), windowsHide: true, timeout: 3_000, encoding: "utf8", signal,
		});
		const value: string = stdout.replace(/\r?\n$/u, "");
		return value === "" ? undefined : value;
	} catch {
		// 取消查询不能被误判为当前目录没有 Git 元数据
		signal?.throwIfAborted();
		// 普通目录、分离 HEAD、尚无提交或没有安装 Git 时，对应元数据不可用
		return undefined;
	}
}

export interface IGitWorktree {
	/** 已确认的 Git 绝对路径 */
	readonly git: string;
	/** 包含当前目录的实际工作树根 */
	readonly root: string;
}

/**
 * 只定位工作树，文件查询无需读取分支和提交
 * @param directory 已核验的查询目录
 * @param signal 本次工作树查询的取消信号
 */
export async function findGitWorktree(directory: string, signal?: AbortSignal): Promise<IGitWorktree | undefined> {
	signal?.throwIfAborted();
	const git: string | undefined = await findWorkspaceGit(directory);
	signal?.throwIfAborted();
	if (git === undefined) {
		return undefined;
	}

	const root: string | undefined = await gitValue(git, directory, ["rev-parse", "--show-toplevel"], signal);
	signal?.throwIfAborted();
	return root === undefined ? undefined : { git, root: await realpath(root) };
}

/**
 * 获取执行根、Git 工作树和当前分支，用于持久化与恢复比对
 * @param executionRoot CLI 启动时选择的目录
 * @param signal 用户取消本次工作区查询的信号
 */
export async function readSessionWorkspace(executionRoot: string, signal?: AbortSignal): Promise<ISessionWorkspace> {
	signal?.throwIfAborted();
	const root: string = await realpath(executionRoot);
	const worktree: IGitWorktree | undefined = await findGitWorktree(root, signal);
	if (worktree === undefined) {
		return { executionRoot: root };
	}

	const { git, root: gitRoot }: IGitWorktree = worktree;
	const [branch, head]: [string | undefined, string | undefined] = await Promise.all([
		gitValue(git, root, ["symbolic-ref", "--quiet", "--short", "HEAD"], signal),
		gitValue(git, root, ["rev-parse", "--verify", "HEAD"], signal),
	]);
	signal?.throwIfAborted();
	return { executionRoot: root, gitRoot, branch, head };
}

/**
 * 在本地阅读结果进入界面前重新核对工作树，包含切到同一提交的新分支
 * @param expected 发起请求时实际解析的目录和 Git 身份
 * @param signal 用户离开面板或切换文件时取消复核
 */
export async function verifyReadingWorkspace(expected: ISessionWorkspace, signal: AbortSignal): Promise<void> {
	const current: ISessionWorkspace = await readSessionWorkspace(expected.executionRoot, signal);
	if (current.executionRoot !== expected.executionRoot || current.gitRoot !== expected.gitRoot ||
		current.branch !== expected.branch || current.head !== expected.head) {
		throw new Error("工作树或分支已变化，已忽略旧结果。请返回来源刷新。");
	}
}
