import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { gitWorkspaceEnvironment, readSessionWorkspace } from "./workspace.js";
import {
	type IWorktreeChange, type IWorktreeDiffLine, type IWorktreeDiffSection, type IWorktreeReview,
	parseWorktreeChanges, readWorktreeDiff, readWorktreeReview,
} from "./worktreeReview.js";

/**
 * 使用明确的临时工作树运行夹具准备命令
 * @param root 测试创建的 Git 工作树
 * @param args Git 内置命令和参数
 */
function git(root: string, ...args: string[]): void {
	execFileSync("git", args, { cwd: root, env: gitWorkspaceEnvironment(), stdio: "pipe", windowsHide: true });
}

/**
 * 只保留需要定位到原文的差异内容
 * @param line Git 补丁中的一行
 */
function diffText(line: IWorktreeDiffLine): boolean {
	return line.oldLine !== undefined || line.newLine !== undefined;
}

/**
 * 选中已知夹具生成的文件，避免路径文字被当作 Git 表达式
 * @param review 当前工作树的实际状态
 * @param path 测试关注的绝对路径
 */
function selectChange(review: IWorktreeReview, path: string): IWorktreeChange {
	/**
	 * 仅匹配夹具的目标文件路径
	 * @param change Git 返回的变更条目
	 */
	function matchesPath(change: IWorktreeChange): boolean {
		return change.path === path;
	}

	const change: IWorktreeChange | undefined = review.changes.find(matchesPath);
	assert.ok(change, `缺少 Git 变更 ${path}`);
	return change;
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
			workspace: await readSessionWorkspace(sub), root, hasGit: true, changes: [
				{ path: join(root, "both.txt"), index: "M", worktree: "M" },
				{ path: join(root, "新 路径.txt"), originalPath: join(root, "old path.txt"), index: "R", worktree: " " },
				{ path: join(sub, "untracked.txt"), index: "?", worktree: "?" },
			],
		});
		const changes: readonly IWorktreeDiffSection[] = await readWorktreeDiff(root,
			selectChange(review, join(root, "both.txt")));
		const [staged, unstaged]: readonly IWorktreeDiffSection[] = changes;
		assert.equal(staged?.kind, "staged");
		assert.equal(staged.status, "ready");
		assert.deepEqual(staged.lines.filter(diffText), [
			{ kind: "deletion", text: "-base", oldLine: 1 },
			{ kind: "addition", text: "+staged", newLine: 1 },
		]);
		assert.equal(unstaged?.kind, "unstaged");
		assert.equal(unstaged.status, "ready");
		assert.deepEqual(unstaged.lines.filter(diffText), [
			{ kind: "deletion", text: "-staged", oldLine: 1 },
			{ kind: "addition", text: "+unstaged", newLine: 1 },
		]);
		const [renamed]: readonly IWorktreeDiffSection[] = await readWorktreeDiff(root,
			selectChange(review, join(root, "新 路径.txt")));
		assert.equal(renamed?.status, "ready");
		assert.deepEqual(renamed.lines.slice(-2), [
			{ kind: "header", text: "rename from old path.txt" },
			{ kind: "header", text: "rename to 新 路径.txt" },
		]);
		const [untracked]: readonly IWorktreeDiffSection[] = await readWorktreeDiff(root,
			selectChange(review, join(sub, "untracked.txt")));
		assert.equal(untracked?.kind, "untracked");
		assert.equal(untracked.status, "ready");
		assert.deepEqual(untracked.lines.filter(diffText), [{ kind: "addition", text: "+new", newLine: 1 }]);
		assert.deepEqual(await readFile(indexPath), before);
		assert.equal(await readFile(join(root, "both.txt"), "utf8"), "unstaged\n");
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 3 });
	}
}

/** 从未提交的仓库读取字面量路径并阻止 Git 内容驱动运行 */
async function omitGitDrivers(): Promise<void> {
	const root: string = await realpath(await mkdtemp(join(tmpdir(), "nca-review-driver-")));
	try {
		git(root, "init", "-q");
		const selected: string = join(root, "a[bc].txt");
		await writeFile(join(root, ".gitattributes"), "*.txt filter=review diff=review\n");
		await writeFile(selected, "before\nmore\n");
		await writeFile(join(root, "ab.txt"), "unrelated\n");
		git(root, "add", "--all");
		git(root, "config", "filter.review.clean", "echo clean > clean-ran; cat");
		git(root, "config", "filter.review.process", "echo process > process-ran");
		git(root, "config", "filter.review.required", "true");
		git(root, "config", "diff.review.command", "echo external > external-ran");
		git(root, "config", "diff.review.textconv", "echo textconv > textconv-ran");
		await writeFile(selected, "after!\nmore\n");
		const review: IWorktreeReview = await readWorktreeReview(root);
		const [staged, unstaged]: readonly IWorktreeDiffSection[] = await readWorktreeDiff(root,
			selectChange(review, selected));
		assert.equal(staged?.status, "ready");
		assert.deepEqual(staged.lines.filter(diffText), [
			{ kind: "addition", text: "+before", newLine: 1 },
			{ kind: "addition", text: "+more", newLine: 2 },
		]);
		assert.equal(unstaged?.status, "ready");
		assert.deepEqual(unstaged.lines.filter(diffText), [
			{ kind: "deletion", text: "-before", oldLine: 1 },
			{ kind: "addition", text: "+after!", newLine: 1 },
			{ kind: "context", text: " more", oldLine: 2, newLine: 2 },
		]);
		for (const driver of ["clean", "process", "external", "textconv"]) {
			await assert.rejects(readFile(join(root, `${driver}-ran`)), { code: "ENOENT" });
		}
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 3 });
	}
}

/** 识别与普通文本差异不共用的状态，并且尊重已经触发的取消 */
async function specialDiffStates(): Promise<void> {
	const root: string = await realpath(await mkdtemp(join(tmpdir(), "nca-review-preview-")));
	try {
		git(root, "init", "-q");
		const binaryPath: string = join(root, "binary.dat");
		const longPath: string = join(root, "long.txt");
		const gonePath: string = join(root, "gone.txt");
		await writeFile(binaryPath, Buffer.from([0, 1, 2, 3]));
		await writeFile(longPath, `${"long line ".repeat(100)}\n`.repeat(3_000));
		await writeFile(gonePath, "removed\n");
		git(root, "add", "--", "gone.txt");
		await rm(gonePath);
		const review: IWorktreeReview = await readWorktreeReview(root);
		const [binary]: readonly IWorktreeDiffSection[] = await readWorktreeDiff(root, selectChange(review, binaryPath));
		assert.equal(binary?.status, "binary");
		assert.deepEqual(binary.lines.filter(diffText), []);
		const [large]: readonly IWorktreeDiffSection[] = await readWorktreeDiff(root, selectChange(review, longPath));
		assert.equal(large?.status, "truncated");
		assert.ok(large.lines.length > 0 && large.lines.length <= 2_000);
		const [, deleted]: readonly IWorktreeDiffSection[] = await readWorktreeDiff(root, selectChange(review, gonePath));
		assert.equal(deleted?.kind, "unstaged");
		assert.deepEqual(deleted.lines.filter(diffText), [{ kind: "deletion", text: "-removed", oldLine: 1 }]);
		assert.deepEqual(await readWorktreeDiff(root, { path: longPath, index: "U", worktree: "U" }), [
			{ kind: "unstaged", status: "conflict", lines: [] },
		]);
		const signal: AbortSignal = AbortSignal.abort();
		await assert.rejects(readWorktreeDiff(root, selectChange(review, longPath), signal), { name: "AbortError" });
		await assert.rejects(readWorktreeReview(root, signal), { name: "AbortError" });
		await assert.rejects(readWorktreeDiff(root, { path: join(root, "..", "outside.txt"), index: "?", worktree: "?" }),
			/审阅路径必须位于 Git 工作树内/u);
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 3 });
	}
}

void test("parseWorktreeChanges 保留 Git 重命名、空格与换行路径", parseUnquotedPaths);
void test("readWorktreeReview 从子目录列出 Git 变更，readWorktreeDiff 分别审阅且保留索引", listDirtyWorktree);
void test("readWorktreeDiff 在 Git 初始暂存区按字面路径比较，跳过外部驱动和过滤器", omitGitDrivers);
void test("readWorktreeDiff 区分 Git 二进制、截断、删除和冲突状态并尊重取消", specialDiffStates);
