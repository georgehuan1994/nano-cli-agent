import assert from "node:assert/strict";
import { link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import { patchDigest } from "../patchEvidence.js";
import type { TPreparedPatch, TResolvedPath } from "../types.js";
import { executeLinuxPatch, prepareLinuxPatch } from "./patch.js";
import { listLinuxDirectory, resolveLinuxPath } from "./paths.js";

/** 路径核验拒绝链接，并在目录枚举中保留链接的类型 */
async function verifyLinuxPaths(): Promise<void> {
	const parent: string = await mkdtemp("/tmp/nano-linux-files-");
	const root: string = join(parent, "workspace");
	const outside: string = join(parent, "outside");
	const signal: AbortSignal = new AbortController().signal;
	try {
		await mkdir(root);
		await mkdir(outside);
		await writeFile(join(outside, "file.txt"), "external");
		await symlink(outside, join(root, "alias"));
		const symlinkChild: TResolvedPath = await resolveLinuxPath({
			workspaceRoot: root, path: "alias/file.txt", type: "file",
		}, signal);
		assert.equal(symlinkChild.status, "denied");
		assert.deepEqual(await resolveLinuxPath({ workspaceRoot: root, path: "../outside/file.txt", type: "file" }, signal),
			{ status: "resolved", path: join(outside, "file.txt") });
		const contents: Awaited<ReturnType<typeof listLinuxDirectory>> = await listLinuxDirectory(root, signal);
		assert.equal(contents.children[0]?.name, "alias");
		assert.ok(contents.children[0].isSymbolicLink());
	} finally {
		await rm(parent, { recursive: true, force: true });
	}
}

/** 补丁处理新增、移动、删除，复验失效的原始内容并拒绝多硬链接 */
async function verifyLinuxPatch(): Promise<void> {
	const root: string = await mkdtemp("/tmp/nano-linux-patch-");
	const signal: AbortSignal = new AbortController().signal;
	const original: string = join(root, "original.txt");
	const moved: string = join(root, "moved.txt");
	const external: string = join(root, "other.txt");
	try {
		await writeFile(original, "before\n");
		const move: string = [
			"*** Begin Patch", "*** Update File: original.txt", "*** Move to: moved.txt",
			"@@", "-before", "+after", "*** End Patch",
		].join("\n");
		const stale: TPreparedPatch = await prepareLinuxPatch(root, move, signal, executeLinuxPatch,
			new Map([[original, patchDigest(Buffer.from("old\n"))]]));
		assert.equal(stale.status, "prepared");
		assert.partialDeepStrictEqual(await stale.apply("host", signal), { status: "conflict", applied: [],
			conflicts: [{ reason: "read_changed", phase: "preflight" }] });
		const prepared: TPreparedPatch = await prepareLinuxPatch(root, move, signal, executeLinuxPatch);
		assert.equal(prepared.status, "prepared");
		await writeFile(original, "other editor\n");
		assert.equal((await prepared.apply("host", signal)).status, "conflict");
		assert.equal(await readFile(original, "utf8"), "other editor\n");

		await writeFile(original, "before\n");
		await link(original, external);
		const withLink: TPreparedPatch = await prepareLinuxPatch(root, move, signal, executeLinuxPatch);
		assert.equal(withLink.status, "prepared");
		assert.equal((await withLink.apply("host", signal)).status, "conflict");
		await rm(external);
		const cleanMove: TPreparedPatch = await prepareLinuxPatch(root, move, signal, executeLinuxPatch);
		assert.equal(cleanMove.status, "prepared");
		assert.partialDeepStrictEqual(await cleanMove.apply("host", signal), { status: "applied",
			evidence: [{ kind: "move", beforePath: original, afterPath: moved,
				afterDigest: patchDigest(Buffer.from("after\n")) }] });
		assert.equal(await readFile(moved, "utf8"), "after\n");
		await assert.rejects(readFile(original), { code: "ENOENT" });

		const replace: string = [
			"*** Begin Patch", "*** Delete File: moved.txt", "*** Add File: new.txt", "+测试", "*** End Patch",
		].join("\n");
		const addAndDelete: TPreparedPatch = await prepareLinuxPatch(root, replace, signal, executeLinuxPatch);
		assert.equal(addAndDelete.status, "prepared");
		assert.equal((await addAndDelete.apply("host", signal)).status, "applied");
		assert.equal(await readFile(join(root, "new.txt"), "utf8"), "测试\n");
		await assert.rejects(readFile(moved), { code: "ENOENT" });
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

void test("Linux file tools 逐级拒绝链接并保留区外普通文件读取", { skip: process.platform !== "linux" }, verifyLinuxPaths);
void test("Linux applyPatch 复验原文、拒绝硬链接并提交文件操作", { skip: process.platform !== "linux" }, verifyLinuxPatch);
