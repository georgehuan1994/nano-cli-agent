import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { link, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { mock, test } from "node:test";

import { patchDigest } from "../patchEvidence.js";
import { PatchReceipt, patchResultSchema } from "../patchResult.js";
import { ExecutionSession } from "../session.js";
import type { IFileBackend, TApplyPatchResult, TListFilesResult, TPreparedPatch, TReadFileResult, TResolvedPath,
	TSearchFilesResult } from "../types.js";
import { createWindowsExecutionBackend } from "./backend.js";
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
	assert.deepEqual(first, { status: "ok", path: outside, lines: [{ line: 1, text: "一行" }], nextLine: 2,
		versionCoverage: "full", version: patchDigest(Buffer.from("一行\n二行")) });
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
	assert.partialDeepStrictEqual(moved, {
		status: "applied", applied: [start, updated], conflicts: [], unapplied: [], uncertain: [],
		evidence: [{ kind: "move", beforePath: start, afterPath: updated,
			beforeDigest: patchDigest(Buffer.from("\ufeff第一行\r\n第二行\r\n")),
			afterDigest: patchDigest(Buffer.from("\ufeff第一行\r\n新内容\r\n")) }],
	});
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
	assert.deepEqual(result.unapplied, [changed]);
	assert.equal(result.conflicts[0].reason, "changed");
	assert.equal(result.conflicts[0].phase, "commit");
	assert.equal(await readFile(changed, "utf8"), "用户已修改\n");
	const linked: string = join(root, "shared.txt");
	await link(changed, linked);
	const denied: TApplyPatchResult = await applyHost(root, "*** Update File: shared.txt\n@@\n-用户已修改\n+不可覆盖");
	assert.equal(denied.status, "conflict");
	assert.deepEqual(denied.applied, []);
	assert.equal(denied.conflicts[0]?.reason, "denied");
	assert.equal(await readFile(changed, "utf8"), "用户已修改\n");
}

/** 测试真实文件冲突和硬链接防护 */
async function conflictsOnDisk(): Promise<void> {
	await fixture(verifyConflicts);
}

/**
 * 读后修改发生在本页范围之外，后台查看文件不能更新模型已知版本
 * @param root 隔离的临时工作区
 */
async function verifyReadVersion(root: string): Promise<void> {
	const added: string = join(root, "new.txt");
	const target: string = join(root, "source.txt");
	const prefix: string = "\ufefffirst\r\n" + "后文\r\n".repeat(10_000);
	const original: string = prefix + "tail";
	const external: string = prefix + "external";
	await writeFile(target, original);
	const execution: ExecutionSession = new ExecutionSession({
		workspaceRoot: root, backend: createWindowsExecutionBackend(), initialScope: "host",
	});
	const patch: string = [
		"*** Begin Patch", "*** Add File: new.txt", "+new", "*** Update File: source.txt",
		"@@", "-first", "+updated", "*** End Patch",
	].join("\n");
	try {
		const page: TReadFileResult = await execution.readFile({ path: target, maxLines: 1 }, { toolCallId: "read" });
		assert.equal(page.status, "ok");
		assert.equal(page.version, patchDigest(Buffer.from(original)));
		assert.deepEqual(page.lines, [{ line: 1, text: "first" }]);
		await writeFile(target, external);
		await execution.readFile({ path: target }, { abortSignal: signal });
		const conflict: TApplyPatchResult = await execution.applyPatch({ patch });
		assert.partialDeepStrictEqual(conflict, {
			status: "conflict", applied: [], unapplied: ["new.txt", "source.txt"], evidence: [], uncertain: [],
			conflicts: [{ path: "source.txt", phase: "preflight", reason: "read_changed",
				expectedDigest: page.version, actualDigest: patchDigest(Buffer.from(external)) }],
		});
		assert.ok(patchResultSchema.safeParse(conflict).success);
		await assert.rejects(readFile(added), { code: "ENOENT" });
		assert.equal(await readFile(target, "utf8"), external);

		await execution.readFile({ path: target }, { toolCallId: "reread" });
		const repaired: TApplyPatchResult = await execution.applyPatch({ patch });
		assert.equal(repaired.status, "applied");
		assert.equal(await readFile(target, "utf8"), external.replace("first", "updated"));
		assert.equal(await readFile(added, "utf8"), "new\n");
		const restore: string = "*** Begin Patch\n*** Update File: source.txt\n@@\n-updated\n+first\n*** End Patch";
		assert.equal((await execution.applyPatch({ patch: restore })).status, "applied");
		assert.equal(await readFile(target, "utf8"), external);
		assert.equal(repaired.evidence?.[1]?.afterDigest, patchDigest(Buffer.from(external.replace("first", "updated"))));
	} finally {
		await execution.close();
	}
}

/** 检查跨页摘要与整批预检 */
async function readVersionOnDisk(): Promise<void> {
	await fixture(verifyReadVersion);
}

/**
 * 先提交第一份文件，再在第二份文件写入前插入并行修改
 * @param root 只包含当前用例文件的目录
 */
async function partialCommit(root: string): Promise<void> {
	const first: string = join(root, "one.txt");
	const second: string = join(root, "two.txt");
	await writeFile(first, "one\r\n");
	await writeFile(second, "two\n");
	const writes: string[] = [];
	const confirm: PatchReceipt["confirm"] = Reflect.get(PatchReceipt.prototype, "confirm");
	/**
	 * 由真实提交记录触发外部编辑，核对修正时只提交第二份文件
	 * @param this 当前写入批次
	 * @param args 真实提交的前后路径和字节
	 */
	function interleave(this: PatchReceipt, ...args: Parameters<PatchReceipt["confirm"]>): void {
		confirm.call(this, ...args);
		assert.ok(args[1] !== undefined);
		writes.push(args[1]);
		if (args[1] === first) {
			writeFileSync(second, "two\nextra\n");
		}
	}

	const spy: ReturnType<typeof mock.method> = mock.method(PatchReceipt.prototype, "confirm", interleave);
	try {
		const pending: string = "*** Update File: two.txt\n@@\n-two\n+second";
		const applied: TApplyPatchResult = await applyHost(root, "*** Update File: one.txt\n@@\n-one\n+first\n" + pending);
		assert.partialDeepStrictEqual(applied, {
			status: "conflict", applied: [first], unapplied: [second], uncertain: [],
			conflicts: [{ path: second, reason: "changed", phase: "commit" }],
			evidence: [{ beforePath: first, afterPath: first, kind: "update" }],
		});
		assert.equal(await readFile(second, "utf8"), "two\nextra\n");
		assert.equal((await applyHost(root, pending)).status, "applied");
		assert.equal(await readFile(first, "utf8"), "first\r\n");
		assert.equal(await readFile(second, "utf8"), "second\nextra\n");
		assert.deepEqual(writes, [first, second]);
	} finally {
		spy.mock.restore();
	}
}

/** 检查写入与外部修改交错时的真实收据 */
async function interleaveOnDisk(): Promise<void> {
	await fixture(partialCommit);
}

/**
 * 一次预检区分目标缺失、段落歧义、上下文变化与二进制
 * @param root 当前磁盘夹具
 */
async function preflightReasons(root: string): Promise<void> {
	await writeFile(join(root, "source.txt"), "first\nanchor\nanchor\n");
	await writeFile(join(root, "other.txt"), "original\n");
	await writeFile(join(root, "binary.dat"), Buffer.from([255, 0, 255]));
	const failure: TApplyPatchResult = await applyHost(root, [
		"*** Delete File: missing.txt",
		"*** Update File: source.txt", "@@", "-first", "+next", "@@ anchor", "+added",
		"*** Update File: other.txt", "@@", "-absent", "+changed",
		"*** Update File: binary.dat", "@@", "-data", "+new",
	].join("\n"));
	assert.equal(failure.status, "conflict");
	assert.equal(failure.conflicts.length, 4);
	assert.partialDeepStrictEqual(failure.conflicts, [
		{ reason: "not_found" }, { reason: "ambiguous", hunk: 2 }, { reason: "context", hunk: 1 }, { reason: "binary" },
	]);
	for (const conflict of failure.conflicts) {
		assert.equal(conflict.phase, "preflight");
		assert.ok(conflict.hint !== undefined && conflict.hint.length > 0);
	}

	assert.equal(await readFile(join(root, "source.txt"), "utf8"), "first\nanchor\nanchor\n");
}

/** 验证真实文件预检的可恢复错误信息 */
async function failureReasonsOnDisk(): Promise<void> {
	await fixture(preflightReasons);
}

void test("Win32 路径核验允许外部只读且拒绝 junction、设备和备用数据流", { skip: windowsOnly }, pathsOnDisk);
void test("Windows 文件工具分页返回行号与字面量搜索结果", { skip: windowsOnly }, pagesOnDisk);
void test("Windows applyPatch 创建、更新、移动和删除实际文件", { skip: windowsOnly }, mutationsOnDisk);
void test("Windows applyPatch 报告已完成的部分变更并拒绝更新硬链接", { skip: windowsOnly }, conflictsOnDisk);
void test("Windows readFile 保留完整字节版本，外部修改后 applyPatch 整批零写", { skip: windowsOnly }, readVersionOnDisk);
void test("Windows applyPatch 首个文件写后并发修改仅修剩余文件", { skip: windowsOnly }, interleaveOnDisk);
void test("Windows applyPatch 报告缺失、锚点歧义、上下文和 binary 冲突", { skip: windowsOnly }, failureReasonsOnDisk);
