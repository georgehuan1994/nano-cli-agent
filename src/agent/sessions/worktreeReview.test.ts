import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { gitWorkspaceEnvironment } from "./workspace.js";
import { type IWorktreeReview, parseWorktreeChanges, readWorktreeReview } from "./worktreeReview.js";

/**
 * 使用明确的临时工作树运行夹具准备命令
 * @param root 测试创建的 Git 工作树
 * @param args Git 内置命令和参数
 */
function git(root: string, ...args: string[]): void {
	execFileSync("git", args, { cwd: root, env: gitWorkspaceEnvironment(), stdio: "pipe", windowsHide: true });
}

/** Git 状态解析保留 NUL 编码的重命名源、空格和换行 */
function parseUnquotedPaths(): void {
	const root: string = process.cwd();
	assert.deepEqual(parseWorktreeChanges(root, "R  新 路径\0旧 路径\0?? 文件\n名\0"), [
		{ path: join(root, "新 路径"), originalPath: join(root, "旧 路径"), index: "R", worktree: " " },
		{ path: join(root, "文件\n名"), index: "?", worktree: "?" },
	]);
}

/** 从 Git 子目录审阅完整脏工作树，保留原始索引和工作文件 */
async function listDirtyWorktree(): Promise<void> {
	const root: string = await realpath(await mkdtemp(join(tmpdir(), "nca-review-git-")));
	try {
		const sub: string = join(root, "sub");
		await mkdir(sub);
		git(root, "init", "-q");
		await writeFile(join(root, ".gitignore"), "ignored.txt\n");
		await writeFile(join(root, "both.txt"), "base\n");
		await writeFile(join(root, "old path.txt"), "contents\n");
		git(root, "add", "--", ".gitignore", "both.txt", "old path.txt");
		git(root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false",
			"-c", `core.hooksPath=${sub}`, "commit", "-qm", "fixture");
		await writeFile(join(root, "both.txt"), "staged\n");
		git(root, "add", "--", "both.txt");
		await writeFile(join(root, "both.txt"), "unstaged\n");
		git(root, "mv", "--", "old path.txt", "新 路径.txt");
		await writeFile(join(sub, "untracked.txt"), "new\n");
		await writeFile(join(root, "ignored.txt"), "ignored\n");
		const indexPath: string = join(root, ".git", "index");
		const before: Buffer = await readFile(indexPath);
		const review: IWorktreeReview = await readWorktreeReview(sub);
		assert.deepEqual(review, {
			root, hasGit: true, changes: [
				{ path: join(root, "both.txt"), index: "M", worktree: "M" },
				{ path: join(root, "新 路径.txt"), originalPath: join(root, "old path.txt"), index: "R", worktree: " " },
				{ path: join(sub, "untracked.txt"), index: "?", worktree: "?" },
			],
		});
		assert.deepEqual(await readFile(indexPath), before);
		assert.equal(await readFile(join(root, "both.txt"), "utf8"), "unstaged\n");
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 3 });
	}
}

void test("parseWorktreeChanges 保留 Git 重命名、空格与换行路径", parseUnquotedPaths);
void test("readWorktreeReview 从子目录列出 Git 暂存、未暂存及未跟踪变更", listDirtyWorktree);
