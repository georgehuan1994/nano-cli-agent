import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, rmdir, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import {
	findProjectInstructionsPath, type IProjectInstructions, readProjectInstructions,
} from "./projectInstructions.js";

/**
 * 创建没有继承项目规则的临时目录
 * @param context 注册清理操作的测试上下文
 */
async function temporaryWorkspace(context: TestContext): Promise<string> {
	const root: string = await realpath(await mkdtemp(join(tmpdir(), "nca-instructions-")));

	/** 删除测试创建的规则及目录标记 */
	async function cleanup(): Promise<void> {
		await rm(root, { recursive: true, force: true });
	}

	context.after(cleanup);
	return root;
}

/**
 * 验证 Git 子目录忽略同名文件，且下一次读取才采用规则改动
 * @param context 注册临时工作区的测试上下文
 */
async function discoverGitRoot(context: TestContext): Promise<void> {
	const root: string = await temporaryWorkspace(context);
	const child: string = join(root, "示例 子目录");
	const rules: string = join(root, "AGENTS.md");
	await mkdir(join(root, ".git"));
	await mkdir(child);
	await writeFile(join(child, "AGENTS.md"), "子目录规则\n");
	await writeFile(rules, "根规则保留中文\n");
	assert.equal(await findProjectInstructionsPath(child), rules);
	const first: IProjectInstructions | undefined = await readProjectInstructions(child);
	assert.deepEqual(first, { path: rules, text: "根规则保留中文\n" });
	assert.ok(Object.isFrozen(first));
	await writeFile(rules, "下一轮采用新规则\n");
	assert.deepEqual(first, { path: rules, text: "根规则保留中文\n" });
	assert.deepEqual(await readProjectInstructions(child), { path: rules, text: "下一轮采用新规则\n" });
}

/**
 * 验证 Git worktree 标记文件定位到新检出自己的规则
 * @param context 注册临时工作区的测试上下文
 */
async function discoverLinkedWorktree(context: TestContext): Promise<void> {
	const root: string = await temporaryWorkspace(context);
	const gitdir: string = join(root, "metadata", ".git", "worktrees", "linked");
	const worktree: string = join(root, "linked");
	const child: string = join(worktree, "src");
	const rules: string = join(worktree, "AGENTS.md");
	await mkdir(gitdir, { recursive: true });
	await mkdir(child, { recursive: true });
	await writeFile(join(worktree, ".git"), `gitdir: ${gitdir}\n`);
	await writeFile(rules, "链接检出的规则\n");
	assert.equal(await findProjectInstructionsPath(child), rules);
}

/**
 * 验证链接到独立元数据目录的 Git 检出仍使用工作树根的规则
 * @param context 注册临时工作区的测试上下文
 */
async function discoverLinkedMetadata(context: TestContext): Promise<void> {
	const root: string = await temporaryWorkspace(context);
	const metadata: string = join(root, "metadata");
	const worktree: string = join(root, "worktree");
	const child: string = join(worktree, "src");
	const rules: string = join(worktree, "AGENTS.md");
	const marker: string = join(worktree, ".git");
	await mkdir(metadata);
	await mkdir(child, { recursive: true });
	await symlink(metadata, marker, process.platform === "win32" ? "junction" : "dir");
	try {
		await writeFile(rules, "独立 Git 元数据目录对应的规则\n");
		assert.equal(await findProjectInstructionsPath(child), rules);
	} finally {
		// 先断开链接，避免 Windows 先删除目标后无法通过递归清理移除链接
		if (process.platform === "win32") {
			await rmdir(marker);
		} else {
			await unlink(marker);
		}
	}
}

/**
 * 验证普通目录仅使用执行根的规则，文件缺失时维持默认行为
 * @param context 注册临时工作区的测试上下文
 */
async function discoverExecutionRoot(context: TestContext): Promise<void> {
	const root: string = await temporaryWorkspace(context);
	const child: string = join(root, "work");
	const rules: string = join(child, "AGENTS.md");
	await mkdir(child);
	await writeFile(join(root, "AGENTS.md"), "普通父目录的规则\n");
	assert.equal(await readProjectInstructions(child), undefined);
	await writeFile(rules, "执行根的规则\n");
	assert.deepEqual(await readProjectInstructions(child), { path: rules, text: "执行根的规则\n" });
}

/**
 * 验证目录不能被读取为规则，取消也会结束规则发现
 * @param context 注册临时工作区的测试上下文
 */
async function reportInvalidEntry(context: TestContext): Promise<void> {
	const root: string = await temporaryWorkspace(context);
	const path: string = join(root, "AGENTS.md");
	await mkdir(path);
	await assert.rejects(readProjectInstructions(root), { message: `项目规则 ${path} 必须是普通文件。` });
	const failure: Error = new Error("已取消本轮");
	await assert.rejects(findProjectInstructionsPath(root, AbortSignal.abort(failure)), failure);
}

void test("readProjectInstructions 从 Git 子目录读取根 AGENTS.md 并冻结本轮快照", discoverGitRoot);
void test("findProjectInstructionsPath 从 Git worktree 子目录定位独立检出的 AGENTS.md", discoverLinkedWorktree);
void test("findProjectInstructionsPath 支持 .git 目录链接并使用工作树根的 AGENTS.md", discoverLinkedMetadata);
void test("readProjectInstructions 在普通目录仅查找执行根 AGENTS.md 并允许文件缺失", discoverExecutionRoot);
void test("readProjectInstructions 拒绝非普通 AGENTS.md 并保留取消原因", reportInvalidEntry);
