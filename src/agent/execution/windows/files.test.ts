import assert from "node:assert/strict";
import { link, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { test } from "node:test";

import type { IFileBackend, TApplyPatchResult, TListFilesResult, TPreparedPatch, TReadFileResult, TResolvedPath,
	TSearchFilesResult } from "../types.js";
import { createWindowsFileBackend } from "./files.js";
import { resolveWindowsPath, withVerifiedWindowsPath } from "./paths.js";

const windowsOnly: boolean = process.platform !== "win32" || process.arch !== "x64";
const signal: AbortSignal = new AbortController().signal;

/** 这组文件接口测试只使用已授权的宿主路径 */
function requireWorkspaceWriter(): Promise<TApplyPatchResult> {
	assert.fail("工作区变更应由受限后端执行");
}

const backend: IFileBackend = createWindowsFileBackend(requireWorkspaceWriter);

/**
 * 在确认过的临时根下用实际 NTFS 路径测试
 * @param work 测试需要调用的实际 Windows 操作
 */
async function fixture(work: (root: string) => Promise<void>): Promise<void> {
	const temp: string = await realpath(tmpdir());
	const root: string = await mkdtemp(join(temp, "nano-windows-files-"));
	try {
		await work(root);
	} finally {
		assert.ok((await realpath(root)).startsWith(temp + sep + "nano-windows-files-"));
		await rm(root, { recursive: true, force: true });
	}
}

/**
 * 使用正常后端预检和提交宿主文件
 * @param root 工作区根
 * @param body Begin Patch 和 End Patch 之间的内容
 */
async function applyHost(root: string, body: string): Promise<TApplyPatchResult> {
	const prepared: TPreparedPatch = await backend.preparePatch(
		root, "*** Begin Patch\n" + body + "\n*** End Patch", signal,
	);
	assert.equal(prepared.status, "prepared");
	return prepared.apply("host", signal);
}

/**
 * 验证真实外部文件可读且拒绝非常规路径及链接
 * @param root 测试的独立临时根
 */
async function verifyPaths(root: string): Promise<void> {
	const work: string = join(root, "work");
	const outside: string = join(root, "outside.txt");
	await mkdir(work);
	await writeFile(outside, "一行\n二行");
	const resolved: TResolvedPath = await resolveWindowsPath(
		{ workspaceRoot: work, path: "..\\outside.txt", type: "file" }, signal,
	);
	assert.deepEqual(resolved, { status: "resolved", path: outside });
	const first: TReadFileResult = await backend.readFile({ workspaceRoot: work, path: outside, maxLines: 1 }, signal);
	assert.deepEqual(first, { status: "ok", path: outside, lines: [{ line: 1, text: "一行" }], nextLine: 2 });
	const binary: string = join(work, "photo.png");
	await writeFile(binary, Buffer.from("89504e470d0a1a0a000102", "hex"));
	const image: TReadFileResult = await backend.readFile({ workspaceRoot: work, path: binary }, signal);
	assert.ok(image.status === "binary" && image.fileType === "image/png");
	await symlink(root, join(work, "link"), "junction");
	for (const path of ["link\\outside.txt", "NUL", outside + ":data", "\\\\?\\C:\\file.txt"]) {
		const rejected: TResolvedPath = await resolveWindowsPath({ workspaceRoot: work, path, type: "file" }, signal);
		assert.equal(rejected.status, "unavailable");
	}

	/** 实际打开的目录链保持不可重命名，直到读取完成 */
	async function checkLocked(): Promise<void> {
		await assert.rejects(rename(work, join(root, "move-before-release")));
	}

	await withVerifiedWindowsPath(work, "directory", checkLocked);
	await rename(work, join(root, "moved-after-release"));
}

/** 测试实际路径核验及 Windows 文件句柄保护 */
async function pathsOnDisk(): Promise<void> {
	await fixture(verifyPaths);
}

/**
 * 在受保护的真实目录内按名称和搜索位置翻页
 * @param root 测试的独立临时根
 */
async function verifyPaging(root: string): Promise<void> {
	const child: string = join(root, "a");
	const firstPath: string = join(child, "first.txt");
	const nextPath: string = join(root, "a.txt");
	await mkdir(child);
	await writeFile(firstPath, "查 .* 字面量\n再查 .* 字面量\n");
	await writeFile(nextPath, "查 .* 第三处\n查 .* 第四处\n");
	const list: TListFilesResult = await backend.listFiles({ workspaceRoot: root, path: root, limit: 1 }, signal);
	assert.equal(list.status, "ok");
	assert.equal(list.entries[0]?.path, child);
	assert.ok(list.nextCursor !== undefined);
	const listNext: TListFilesResult = await backend.listFiles({
		workspaceRoot: root, path: root, limit: 1, cursor: list.nextCursor,
	}, signal);
	assert.equal(listNext.status, "ok");
	assert.equal(listNext.entries[0]?.path, nextPath);

	const first: TSearchFilesResult = await backend.searchFiles({
		workspaceRoot: root, path: root, limit: 2, query: ".*",
	}, signal);
	assert.equal(first.status, "ok");
	assert.deepEqual(first.matches, [
		{ path: firstPath, line: 1, text: "查 .* 字面量" }, { path: firstPath, line: 2, text: "再查 .* 字面量" },
	]);
	assert.ok(first.nextCursor !== undefined);
	const second: TSearchFilesResult = await backend.searchFiles({
		workspaceRoot: root, path: root, limit: 2, query: ".*", cursor: first.nextCursor,
	}, signal);
	assert.equal(second.status, "ok");
	assert.equal(second.matches[0]?.path, nextPath);
	assert.equal(second.matches[1]?.line, 2);
	assert.equal(second.nextCursor, undefined);
	const mismatched: TSearchFilesResult = await backend.searchFiles({
		workspaceRoot: root, path: root, limit: 2, query: "再查", cursor: first.nextCursor,
	}, signal);
	assert.equal(mismatched.status, "invalid_input");
}

/** 测试真实目录和字面量文件分页 */
async function pagesOnDisk(): Promise<void> {
	await fixture(verifyPaging);
}

/**
 * 检查补丁通过同一实际文件句柄完成新增、更新、重命名和删除
 * @param root 只用于测试的 NTFS 文件夹
 */
async function verifyPatch(root: string): Promise<void> {
	const start: string = join(root, "文件.txt");
	const updated: string = join(root, "更新.txt");
	assert.equal((await applyHost(root, "*** Add File: 文件.txt\n+第一行\n+第二行")).status, "applied");
	await writeFile(start, "\ufeff第一行\r\n第二行\r\n");
	const moved: TApplyPatchResult = await applyHost(
		root, "*** Update File: 文件.txt\n*** Move to: 更新.txt\n@@\n 第一行\n-第二行\n+新内容",
	);
	assert.deepEqual(moved, { status: "applied", applied: [start, updated], conflicts: [] });
	assert.equal(await readFile(updated, "utf8"), "\ufeff第一行\r\n新内容\r\n");
	await assert.rejects(readFile(start), { code: "ENOENT" });
	assert.equal((await applyHost(root, "*** Delete File: 更新.txt")).status, "applied");
	await assert.rejects(readFile(updated), { code: "ENOENT" });
}

/** 测试宿主授权后的真实补丁变更 */
async function mutationsOnDisk(): Promise<void> {
	await fixture(verifyPatch);
}

/**
 * 验证补丁冲突保留已经发生的变更，并阻止通过硬链接修改共享对象
 * @param root 测试的独立临时根
 */
async function verifyConflicts(root: string): Promise<void> {
	const changed: string = join(root, "changed.txt");
	const added: string = join(root, "first.txt");
	await writeFile(changed, "预检内容\n");
	const prepared: TPreparedPatch = await backend.preparePatch(root, [
		"*** Begin Patch", "*** Add File: first.txt", "+先完成", "*** Update File: changed.txt",
		"@@", "-预检内容", "+补丁内容", "*** End Patch",
	].join("\n"), signal);
	assert.equal(prepared.status, "prepared");
	await writeFile(changed, "用户已修改\n");
	const result: TApplyPatchResult = await prepared.apply("host", signal);
	assert.equal(result.status, "conflict");
	assert.deepEqual(result.applied, [added]);
	assert.equal(result.conflicts[0]?.path, changed);
	assert.equal(await readFile(changed, "utf8"), "用户已修改\n");
	const linked: string = join(root, "shared.txt");
	await link(changed, linked);
	const denied: TApplyPatchResult = await applyHost(root, "*** Update File: shared.txt\n@@\n-用户已修改\n+不可覆盖");
	assert.equal(denied.status, "conflict");
	assert.deepEqual(denied.applied, []);
	assert.equal(await readFile(changed, "utf8"), "用户已修改\n");
}

/** 测试真实文件冲突和硬链接防护 */
async function conflictsOnDisk(): Promise<void> {
	await fixture(verifyConflicts);
}

void test("Win32 路径核验允许外部只读且拒绝 junction、设备和备用数据流", { skip: windowsOnly }, pathsOnDisk);
void test("Windows 文件工具分页返回行号与字面量搜索结果", { skip: windowsOnly }, pagesOnDisk);
void test("Windows applyPatch 创建、更新、移动和删除实际文件", { skip: windowsOnly }, mutationsOnDisk);
void test("Windows applyPatch 报告已完成的部分变更并拒绝更新硬链接", { skip: windowsOnly }, conflictsOnDisk);
