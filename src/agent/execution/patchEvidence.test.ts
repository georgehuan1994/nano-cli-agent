import assert from "node:assert/strict";
import { test } from "node:test";

import { createPatchEvidence, type IPatchEvidence, patchDigest, patchEvidenceSchema } from "./patchEvidence.js";

/** 检查新增、删除、移动和原位更新的实际路径、完整摘要与两侧行号 */
function compareChanges(): void {
	const original: Buffer = Buffer.from("\uFEFF标题\r\n之前\r\n末尾\r\n");
	const next: Buffer = Buffer.from("\uFEFF标题\r\n之后\r\n新行\r\n末尾\r\n");
	const created: IPatchEvidence = createPatchEvidence(undefined, "a.txt", undefined, original);
	assert.equal(created.kind, "add");
	assert.equal(created.additions, 3);
	assert.equal(created.deletions, 0);
	assert.equal(created.afterDigest, patchDigest(original));
	assert.equal(created.beforeDigest, undefined);
	assert.equal(created.lines[0]?.text, "@@ -0,0 +1,3 @@");
	assert.deepEqual(created.lines[1], { kind: "addition", text: "+\uFEFF标题\r", newLine: 1 });

	const changed: IPatchEvidence = createPatchEvidence("a.txt", "a.txt", original, next);
	assert.deepEqual(changed.lines, [
		{ kind: "header", text: "@@ -1,3 +1,4 @@" },
		{ kind: "context", text: " \uFEFF标题\r", oldLine: 1, newLine: 1 },
		{ kind: "deletion", text: "-之前\r", oldLine: 2 },
		{ kind: "addition", text: "+之后\r", newLine: 2 },
		{ kind: "addition", text: "+新行\r", newLine: 3 },
		{ kind: "context", text: " 末尾\r", oldLine: 3, newLine: 4 },
	]);
	assert.partialDeepStrictEqual(changed, {
		kind: "update", beforeDigest: created.afterDigest, status: "complete", additions: 2, deletions: 1,
	});
	const moved: IPatchEvidence = createPatchEvidence("a.txt", "子目录/b.txt", next, next);
	assert.partialDeepStrictEqual(moved, {
		kind: "move", beforePath: "a.txt", afterPath: "子目录/b.txt", beforeDigest: changed.afterDigest,
		additions: 0, deletions: 0, lines: [],
	});
	const removed: IPatchEvidence = createPatchEvidence("子目录/b.txt", undefined, next, undefined);
	assert.equal(removed.kind, "delete");
	assert.equal(removed.deletions, 4);
	assert.equal(removed.lines[0]?.text, "@@ -1,4 +0,0 @@");
	assert.deepEqual(removed.lines[4], { kind: "deletion", text: "-末尾\r", oldLine: 4 });
	for (const item of [created, changed, moved, removed]) {
		assert.deepEqual(patchEvidenceSchema.parse(JSON.parse(JSON.stringify(item))), item);
	}

	assert.equal(patchEvidenceSchema.safeParse({ ...changed, afterDigest: undefined }).success, false);
	assert.equal(patchEvidenceSchema.safeParse({ ...moved, afterPath: "a.txt" }).success, false);
}

/** 双段预览各自计算前后行号，缺失末尾换行时保留单独标记 */
function separateHunks(): void {
	const lines: string = "中间\n".repeat(10);
	const proof: IPatchEvidence = createPatchEvidence(
		"file", "file", Buffer.from("首行\n" + lines + "原尾行\n"), Buffer.from("新\n首行\n" + lines + "尾行"),
	);
	assert.equal(proof.additions, 2);
	assert.equal(proof.deletions, 1);
	assert.deepEqual(proof.lines.at(-3), { kind: "deletion", oldLine: 12, text: "-原尾行" });
	assert.deepEqual(proof.lines.at(-2), { kind: "addition", newLine: 13, text: "+尾行" });
	assert.equal(proof.lines.at(-1)?.kind, "header");
	assert.match(proof.lines.at(-1)?.text ?? "", /No newline/u);
	assert.match(proof.lines[4]?.text ?? "", /@@ -10,3 \+11,3 @@/u);
}

/** 截断仅影响预览，超出计算预算或无法解码时不推断行数 */
function boundEvidence(): void {
	const long: Buffer = Buffer.from("🙂".repeat(30_000) + "\n" + "正文\n".repeat(500));
	const preview: IPatchEvidence = createPatchEvidence(undefined, "new", undefined, long);
	assert.equal(preview.status, "truncated");
	assert.equal(preview.lines.length, 256);
	assert.equal(preview.additions, 501);
	assert.equal(preview.lines[1]?.text.endsWith("…"), true);
	assert.equal(Buffer.from(preview.lines[1].text).toString(), preview.lines[1].text);
	assert.equal(preview.afterDigest, patchDigest(long));
	const oversized: IPatchEvidence = createPatchEvidence("large", undefined, Buffer.alloc(2_100_000, 97), undefined);
	assert.equal(oversized.status, "truncated");
	assert.equal(oversized.deletions, undefined);
	assert.deepEqual(oversized.lines, []);
	for (const bytes of [Buffer.from([0, 1]), Buffer.from([255, 254])]) {
		const binary: IPatchEvidence = createPatchEvidence("binary", undefined, bytes, undefined);
		assert.equal(binary.status, "binary");
		assert.equal(binary.beforeDigest, patchDigest(bytes));
		assert.equal(binary.deletions, undefined);
		assert.deepEqual(binary.lines, []);
	}
}

void test("createPatchEvidence 从 BOM 和 CRLF 原始字节生成增删、修改与移动证据", compareChanges);
void test("createPatchEvidence 对多个 hunk 分别标行号并记录末尾缺少换行", separateHunks);
void test("createPatchEvidence 遇到超长 Unicode、过大文件或二进制时限制预览", boundEvidence);
