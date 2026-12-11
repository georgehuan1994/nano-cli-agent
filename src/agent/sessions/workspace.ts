import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { promisify } from "node:util";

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
	const env: NodeJS.ProcessEnv = { ...process.env };
	for (const key of Object.keys(env)) {
		if (key.toUpperCase().startsWith("GIT_")) {
			env[key] = undefined;
		}
	}

	return env;
}

/**
 * 从明确的执行根查询本地 Git 元数据
 * @param root 已解析的执行根
 * @param args Git 内置只读命令及参数
 */
async function gitValue(root: string, args: readonly string[]): Promise<string | undefined> {
	try {
		const { stdout }: { stdout: string } = await execGit("git", [...args], {
			cwd: root, env: gitWorkspaceEnvironment(), windowsHide: true, timeout: 3_000, encoding: "utf8",
		});
		const value: string = stdout.replace(/\r?\n$/u, "");
		return value === "" ? undefined : value;
	} catch {
		// 普通目录、分离 HEAD、尚无提交或没有安装 Git 时，对应元数据不可用
		return undefined;
	}
}

/**
 * 获取执行根、Git 工作树和当前分支，用于持久化与恢复比对
 * @param executionRoot CLI 启动时选择的目录
 */
export async function readSessionWorkspace(executionRoot: string): Promise<ISessionWorkspace> {
	const root: string = await realpath(executionRoot);
	const gitRootValue: string | undefined = await gitValue(root, ["rev-parse", "--show-toplevel"]);
	if (gitRootValue === undefined) {
		return { executionRoot: root };
	}

	const [gitRoot, branch, head]: [string, string | undefined, string | undefined] = await Promise.all([
		realpath(gitRootValue), gitValue(root, ["symbolic-ref", "--quiet", "--short", "HEAD"]),
		gitValue(root, ["rev-parse", "--verify", "HEAD"]),
	]);
	return { executionRoot: root, gitRoot, branch, head };
}
