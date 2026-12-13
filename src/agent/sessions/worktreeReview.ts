import { execFile, type ExecFileOptionsWithStringEncoding } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";

import {
	findWorkspaceGit, gitWorkspaceEnvironment, type ISessionWorkspace, readSessionWorkspace,
} from "./workspace.js";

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
	/** 查询状态时的执行根、工作树、分支与提交，后续读取据此复核 */
	readonly workspace: ISessionWorkspace;
	/** 审阅所用的项目根目录 */
	readonly root: string;
	/** 当前项目是否有可查询的工作树 */
	readonly hasGit: boolean;
	/** 来自 Git 状态输出的原始路径和状态 */
	readonly changes: readonly IWorktreeChange[];
}

export interface IWorktreeDiffLine {
	/** 统一差异中此行承担的角色 */
	readonly kind: "header" | "hunk" | "context" | "addition" | "deletion";
	/** Git 输出的原文，保留补丁前缀 */
	readonly text: string;
	/** 变更前的行号，添加行和元数据省略 */
	readonly oldLine?: number;
	/** 变更后的行号，删除行和元数据省略 */
	readonly newLine?: number;
}

export interface IWorktreeDiffSection {
	/** 此段使用的暂存、工作树或新增文件基线 */
	readonly kind: "staged" | "unstaged" | "untracked";
	/** 文本可用性及需要单独显示的状态 */
	readonly status: "ready" | "empty" | "binary" | "conflict" | "truncated";
	/** 可显示的统一差异行 */
	readonly lines: readonly IWorktreeDiffLine[];
}

const execGit: typeof execFile.__promisify__ = promisify(execFile);
const diffByteLimit: number = 256 * 1024;
const diffLineLimit: number = 2_000;
const gitFlags: readonly string[] = [
	"--no-pager", "--no-optional-locks", "--literal-pathspecs",
	"-c", "core.fsmonitor=false", "-c", "core.quotePath=false",
];
const diffFlags: readonly string[] = [
	"--patch", "--no-color", "--no-ext-diff", "--no-textconv", "--no-relative", "--unified=3",
	"--src-prefix=a/", "--dst-prefix=b/",
	"--output-indicator-new=+", "--output-indicator-old=-", "--output-indicator-context= ",
	"--submodule=short", "--ignore-submodules=dirty",
];
const hunkHeader: RegExp = /^@@ -(?<old>\d+)(?:,\d+)? \+(?<new>\d+)(?:,\d+)? @@/u;

/**
 * 用可取消且有界的只读 Git 进程查询本地对象
 * @param root 已核验的工作树根目录
 * @param signal 工作区退出或刷新时触发的取消信号
 * @param maxBuffer stdout 和 stderr 各自的缓存上限
 */
function gitOptions(
	root: string, signal: AbortSignal | undefined, maxBuffer: number,
): ExecFileOptionsWithStringEncoding {
	const env: NodeJS.ProcessEnv = gitWorkspaceEnvironment();
	env["LC_ALL"] = "C";
	return { cwd: root, signal, env, timeout: 5_000, windowsHide: true, maxBuffer, encoding: "utf8" };
}

/**
 * 禁用此工作树配置中所有可能转换文件内容的外部过滤器
 * @param git 已确认的 Git 程序绝对路径
 * @param options 本次只读 Git 查询使用的参数
 */
async function filterOverrides(git: string, options: ExecFileOptionsWithStringEncoding): Promise<string[]> {
	let names: string;
	try {
		const stdout: string = (await execGit(git, [
			...gitFlags, "config", "--includes", "--null", "--name-only", "--get-regexp",
			"^filter[.].*[.](clean|smudge|process|required)$",
		], options)).stdout;
		names = stdout;
	} catch (error) {
		// Git 为配置中没有匹配项返回 1，其余问题需阻止读取
		if (error instanceof Object && "code" in error && error.code === 1 && "stderr" in error && error.stderr === "") {
			return [];
		}

		throw error;
	}

	const overrides: string[] = [];
	for (const name of new Set(names.split("\0"))) {
		if (name !== "") {
			overrides.push("-c", `${name}=${name.endsWith(".required") ? "false" : ""}`);
		}
	}

	return overrides;
}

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
 * 在完整 Git 工作树查询变更，不持有索引锁或执行文件过滤器
 * @param executionRoot 启动时解析的执行目录，可以位于工作树子目录
 * @param signal 工作树视图结束时取消查询
 */
export async function readWorktreeReview(executionRoot: string, signal?: AbortSignal): Promise<IWorktreeReview> {
	const workspace: ISessionWorkspace = await readSessionWorkspace(executionRoot, signal);
	if (workspace.gitRoot === undefined) {
		return { workspace, root: workspace.executionRoot, hasGit: false, changes: [] };
	}

	const root: string = workspace.gitRoot;
	const git: string | undefined = await findWorkspaceGit(root);
	if (git === undefined) {
		return { workspace, root, hasGit: false, changes: [] };
	}

	const options: ExecFileOptionsWithStringEncoding = gitOptions(root, signal, 8 * 1024 * 1024);
	const safeFilters: string[] = await filterOverrides(git, options);
	const { stdout }: {
		/** 保留 Git 状态记录间的 NUL 分隔符 */
		stdout: string;
	} = await execGit(git, [
		...gitFlags, ...safeFilters, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=dirty",
		"--renames",
	], options);
	return { workspace, root, hasGit: true, changes: parseWorktreeChanges(root, stdout) };
}

/**
 * 将工作树条目的路径限制在当前项目，并按 Git 路径分隔符传给字面量 pathspec
 * @param root 审阅所用的真实 Git 根路径
 * @param path 工作树中选中的绝对路径
 */
function gitPath(root: string, path: string): string {
	const inside: string = relative(root, path);
	if (inside === "" || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside) || !isAbsolute(path)) {
		throw new Error("审阅路径必须位于 Git 工作树内。");
	}

	return inside.split(sep).join("/");
}

/**
 * 将 Git 的统一差异解码为可用于文件定位的前后行号
 * @param kind 本节的比较来源
 * @param output 有界的 Git 补丁输出
 * @param incomplete Git 输出是否在结尾之前达到缓冲区限制
 */
function diffSection(kind: IWorktreeDiffSection["kind"], output: string, incomplete: boolean): IWorktreeDiffSection {
	const lines: IWorktreeDiffLine[] = [];
	const rawLines: string[] = output.split("\n");
	if (output.endsWith("\n") || incomplete) {
		rawLines.pop();
	}

	let oldLine: number = 0;
	let newLine: number = 0;
	let inHunk: boolean = false;
	let binary: boolean = false;
	for (const text of rawLines.slice(0, diffLineLimit)) {
		const hunk: Record<string, string> | undefined = hunkHeader.exec(text)?.groups;
		if (hunk !== undefined) {
			oldLine = Number(hunk["old"]);
			newLine = Number(hunk["new"]);
			inHunk = true;
			lines.push({ kind: "hunk", text });
		} else if (inHunk && text.startsWith(" ")) {
			lines.push({ kind: "context", text, oldLine: oldLine++, newLine: newLine++ });
		} else if (inHunk && text.startsWith("-")) {
			lines.push({ kind: "deletion", text, oldLine: oldLine++ });
		} else if (inHunk && text.startsWith("+")) {
			lines.push({ kind: "addition", text, newLine: newLine++ });
		} else if (text !== "") {
			if (text.startsWith("diff --git ")) {
				inHunk = false;
			}

			binary ||= !inHunk && text.startsWith("Binary files ") && text.endsWith(" differ");
			lines.push({ kind: "header", text });
		}
	}

	const status: IWorktreeDiffSection["status"] = incomplete || rawLines.length > diffLineLimit ? "truncated"
		: binary ? "binary" : lines.length === 0 ? "empty" : "ready";
	return { kind, status, lines };
}

/**
 * 执行一次单文件 Git 比较，保留有界输出和可区分的错误状态
 * @param git 已确认的 Git 程序绝对路径
 * @param options 只读子进程的目录、环境和上限
 * @param gitConfig 已禁用的过滤器配置参数
 * @param kind 暂存、工作树或未跟踪的新内容
 * @param flags 对应视图的 git diff 格式参数
 * @param paths 当前 Git 条目的相对路径参数
 */
async function readDiffSection(
	git: string, options: ExecFileOptionsWithStringEncoding, gitConfig: readonly string[],
	kind: IWorktreeDiffSection["kind"], flags: readonly string[], paths: readonly string[],
): Promise<IWorktreeDiffSection> {
	try {
		const stdout: string = (await execGit(git, [
			...gitFlags, ...gitConfig, "diff", ...diffFlags, ...flags, "--", ...paths,
		], options)).stdout;
		return diffSection(kind, stdout, false);
	} catch (error) {
		if (error instanceof Object && "code" in error && "stdout" in error && typeof error.stdout === "string") {
			// `--no-index` 用 1 表示有差异，路径失效时没有可用补丁
			if (error.code === 1 && kind === "untracked" && error.stdout !== "") {
				return diffSection(kind, error.stdout, false);
			}

			if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
				return diffSection(kind, error.stdout, true);
			}
		}

		throw error;
	}
}

/**
 * 避免无索引差异在条目移动后遍历目录或读取工作树以外的路径
 * @param path 之前由 Git 状态列出的未跟踪路径
 * @param signal 离开条目时触发的取消信号
 */
async function checkUntrackedFile(path: string, signal: AbortSignal | undefined): Promise<void> {
	const parent: string = dirname(path);
	const [actualParent, stat]: [Awaited<ReturnType<typeof realpath>>, Awaited<ReturnType<typeof lstat>>] =
		await Promise.all([realpath(parent), lstat(path)]);
	signal?.throwIfAborted();
	if (relative(parent, actualParent) !== "" || (!stat.isFile() && !stat.isSymbolicLink())) {
		throw new Error("未跟踪条目的文件类型或所在目录已变化，请刷新后重试。");
	}
}

/**
 * 读取选中文件的本地差异，将暂存和未暂存比较保留为独立段落
 * @param root 产生该条目的真实 Git 工作树根目录
 * @param change 从工作树状态选中的 Git 条目
 * @param signal 切换文件、刷新或离开审阅时取消查询
 */
export async function readWorktreeDiff(
	root: string, change: IWorktreeChange, signal?: AbortSignal,
): Promise<readonly IWorktreeDiffSection[]> {
	signal?.throwIfAborted();
	const path: string = gitPath(root, change.path);
	const state: string = change.index + change.worktree;
	if (/^(?:DD|AU|UD|UA|DU|AA|UU)$/u.test(state)) {
		return [{ kind: "unstaged", status: "conflict", lines: [] }];
	}

	const git: string | undefined = await findWorkspaceGit(root);
	if (git === undefined) {
		throw new Error("PATH 上找不到工作区以外的 Git。");
	}

	const options: ExecFileOptionsWithStringEncoding = gitOptions(root, signal, diffByteLimit);
	const safeFilters: string[] = await filterOverrides(git, options);
	if (state === "??") {
		await checkUntrackedFile(change.path, signal);
		return [await readDiffSection(git, options, safeFilters, "untracked", ["--no-index"], ["/dev/null", path])];
	}

	const sections: Promise<IWorktreeDiffSection>[] = [];
	const tracked: readonly [kind: "staged" | "unstaged", status: string][] = [
		["staged", change.index], ["unstaged", change.worktree],
	];
	for (const [kind, status] of tracked) {
		if (status === " ") {
			continue;
		}

		const source: string | undefined = /^[RC]$/u.test(status) && change.originalPath !== undefined
			? gitPath(root, change.originalPath) : undefined;
		const findChange: string = status === "C" ? "--find-copies" : "--find-renames";
		const flags: readonly string[] = kind === "staged" ? ["--cached", findChange] : [findChange];
		sections.push(readDiffSection(git, options, safeFilters, kind, flags,
			source === undefined ? [path] : [source, path]));
	}

	return Promise.all(sections);
}
