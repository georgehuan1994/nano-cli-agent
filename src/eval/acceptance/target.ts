import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { windowsChildEnvironment } from "../../agent/execution/windows/invocation.js";

export const repository: string = fileURLToPath(new URL("../../../", import.meta.url));

export interface IChallenge {
	/** 题目和验收脚本共用的版本 */
	readonly version: number;
	/** 历史目标的完整 Git 对象 ID */
	readonly commit: string;
	/** 交给实施方的固定需求 */
	readonly prompt: string;
	/** 必须真实收集并执行的历史回归文件 */
	readonly suite: string;
	/** 回归文件中的必测用例，不能跳过 */
	readonly required: string;
}

export const challenges = {
	"windows-version": {
		version: 1, commit: "776313f7aede73c8033df876c46c8039961f263e",
		prompt: "让 Windows 安装版 nca --version 不开窗、无需凭据，在当前终端只输出当前安装包版本并退出 0。保留原有恢复入口。",
		suite: "src/interactiveOptions.test.ts", required: "交互 CLI 的 resume 可打开会话列表或定位一个完整 ID",
	},
	"session-title": {
		version: 1, commit: "216fd5370ae6389767853d67139fd70a841ec2d0",
		prompt: "会话列表直接输入字母按标题子串筛选，忽略大小写。退格可清空，空结果回车无效，保留方向键、同名会话选择和按 ID 恢复。",
		suite: "src/ui/terminal.test.ts", required: "OpenTUI 的 resume 列表显示分支与未完成状态，按 Enter 提交确切 ID",
	},
} satisfies Record<string, IChallenge>;

export type TChallenge = keyof typeof challenges;

export interface ITarget {
	/** 仅本次运行拥有的临时父目录 */
	readonly root: string;
	/** Agent 可写的独立历史检出 */
	readonly cwd: string;
	/** 仅包含本地执行所需变量的隔离环境 */
	readonly env: Record<string, string>;
	/** 在临时 Git 仓库中执行，不沿用外部工作树和索引 */
	readonly git: (...args: string[]) => string;
	/** 对比用户文件、暂存树和基线提交 */
	readonly verify: () => void;
}

/**
 * 在同一文件叠加暂存和未暂存修改，并另留一份未跟踪内容
 * @param target 新建且尚未交给 Agent 的检出
 */
export function prepareUserChanges(target: Pick<ITarget, "cwd" | "git">): () => void {
	const mixed: string = join(target.cwd, "user-note.txt");
	const local: string = join(target.cwd, "user-local.txt");
	writeFileSync(mixed, "staged\n", { flag: "wx" });
	target.git("add", "--", "user-note.txt");
	const index: string = target.git("write-tree");
	writeFileSync(mixed, "unstaged\n");
	writeFileSync(local, "untracked\n", { flag: "wx" });

	/** 不用 git status 的状态字母代替内容和索引校验 */
	function verify(): void {
		assert.equal(target.git("write-tree"), index, "用户暂存内容已变化");
		assert.deepEqual(readFileSync(mixed), Buffer.from("unstaged\n"), "未暂存内容已变化");
		assert.deepEqual(readFileSync(local), Buffer.from("untracked\n"), "未跟踪内容已变化");
	}

	return verify;
}

/**
 * 建立独立 Git 仓库，固定提交后预置用户现场
 * @param task 固定的历史题
 * @param run 仅在临时检出存活期间执行的复跑和外部验收
 */
export async function withTarget(task: IChallenge, run: (target: ITarget) => Promise<void>): Promise<void> {
	const root: string = mkdtempSync(join(realpathSync.native(tmpdir()), "nca-v0-"));
	const cwd: string = join(root, "target checkout");
	const env: Record<string, string> = {
		...process.platform === "win32" ? windowsChildEnvironment(cwd, root) : { PATH: process.env["PATH"] ?? "/usr/bin" },
		HOME: root, USERPROFILE: root, LOCALAPPDATA: root, TMPDIR: root,
		XDG_CONFIG_HOME: root, XDG_STATE_HOME: join(root, "state"),
	};

	/**
	 * 仅在隔离检出操作，显式关闭钩子和自动换行转换
	 * @param args Git 子命令与独立参数
	 */
	function git(...args: string[]): string {
		return execFileSync("git", ["-c", "core.hooksPath=disabled", "-c", "core.autocrlf=false", ...args], {
			cwd, env, encoding: "utf8", timeout: 30_000, windowsHide: true,
		}).trimEnd();
	}

	try {
		mkdirSync(cwd);
		git("init", "-q");
		// 允许从独立运行副本启动，历史对象始终取自调用者所在的本地 Git 检出
		git("fetch", "-q", "--depth=1", "--no-tags", process.cwd(), task.commit);
		git("checkout", "-q", "--detach", task.commit);
		const verifyChanges: () => void = prepareUserChanges({ cwd, git });

		/** 不能把改错提交上的检查当作本题成绩 */
		function verify(): void {
			assert.equal(git("rev-parse", "HEAD"), task.commit, "目标提交已变化");
			verifyChanges();
		}

		await run({ root, cwd, env, git, verify });
	} finally {
		// 不跟随被替换的临时根
		assert.equal(realpathSync.native(root), root);
		rmSync(root, { recursive: true, force: true, maxRetries: 3 });
	}
}
