import { createHash } from "node:crypto";

import { type StructuredPatch, structuredPatch } from "diff";
import { z } from "zod";

const MAX_CHARS: number = 16_384;
const MAX_LINES: number = 256;
const MAX_FILE_BYTES: number = 2 * 1024 * 1024;
const MAX_FILE_LINES: number = 100_000;

interface IPatchLine {
	/** 实际差异行的用途，文件末尾缺少换行的提示也作为 header */
	readonly kind: "header" | "addition" | "deletion" | "context";
	/** 变更前的一基行号，新增行不占位置 */
	readonly oldLine?: number | undefined;
	/** 变更后的一基行号，删除行不占位置 */
	readonly newLine?: number | undefined;
	/** 保留行首的增删符号，显示前仍按不可信文本处理 */
	readonly text: string;
}

export interface IPatchEvidence {
	/** 本次已提交的具体操作，移动时可同时包含正文变化 */
	readonly kind: "add" | "delete" | "update" | "move";
	/** 修改前实际路径，新增时省略 */
	readonly beforePath?: string | undefined;
	/** 修改后实际路径，删除时省略 */
	readonly afterPath?: string | undefined;
	/** 提交前全文件的 SHA-256 十六进制摘要 */
	readonly beforeDigest?: string | undefined;
	/** 落盘字节的 SHA-256 十六进制摘要 */
	readonly afterDigest?: string | undefined;
	/** 完整行差异中的新增行总数，无法计算时不推断 */
	readonly additions?: number | undefined;
	/** 完整行差异中的删除行总数，无法计算时不推断 */
	readonly deletions?: number | undefined;
	/** 正文证据的保存范围，与文件是否已经写入分开 */
	readonly status: "complete" | "truncated" | "binary";
	/** 只保存本次编辑前后实际差异的有界预览 */
	readonly lines: readonly IPatchLine[];
}

/**
 * 校验两端路径和摘要必须成对，避免将残缺记录判成轮次净变化为空
 * @param item 读取或提交的单文件证据
 */
function validEvidence(item: IPatchEvidence): boolean {
	const before: boolean = item.kind !== "add";
	const after: boolean = item.kind !== "delete";
	if (before !== (item.beforePath !== undefined) || after !== (item.afterPath !== undefined)
		|| before !== (item.beforeDigest !== undefined) || after !== (item.afterDigest !== undefined)
		|| (item.kind === "update") !== (item.beforePath === item.afterPath)
		|| (item.additions === undefined) !== (item.deletions === undefined)
		|| (item.status === "complete" && item.additions === undefined)) {
		return false;
	}

	let size: number = 0;
	for (const line of item.lines) {
		size += line.text.length;
	}

	return size <= MAX_CHARS;
}

const digestSchema: z.ZodType<string> = z.hex().length(64);
export const patchEvidenceSchema: z.ZodType<IPatchEvidence> = z.strictObject({
	kind: z.enum(["add", "delete", "update", "move"]),
	beforePath: z.string().min(1).optional(), afterPath: z.string().min(1).optional(),
	beforeDigest: digestSchema.optional(), afterDigest: digestSchema.optional(),
	additions: z.int().nonnegative().optional(), deletions: z.int().nonnegative().optional(),
	status: z.enum(["complete", "truncated", "binary"]),
	lines: z.array(z.strictObject({
		kind: z.enum(["header", "addition", "deletion", "context"]),
		oldLine: z.int().positive().optional(), newLine: z.int().positive().optional(),
		text: z.string().max(MAX_CHARS),
	})).max(MAX_LINES),
}).refine(validEvidence);

/**
 * 只按原始字节计算摘要，不能在折叠换行或移除 BOM 后计算
 * @param bytes 已确认的一端文件内容
 */
export function patchDigest(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

/**
 * 在令牌化前限制极多短行文件所需的数组空间
 * @param text 已经通过字节边界检查的 UTF-8 正文
 */
function tooManyLines(text: string): boolean {
	let total: number = 0;
	for (let i: number = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) {
		if (++total > MAX_FILE_LINES) {
			return true;
		}
	}

	return false;
}

type TPreview = Pick<IPatchEvidence, "lines" | "additions" | "deletions" | "status">;

/**
 * 从实际 hunk 计算总数和有界正文，行号分别按增删前进
 * @param patch 由同一提交的准确前后文本生成的行差异
 */
function preview(patch: StructuredPatch): TPreview {
	const lines: IPatchLine[] = [];
	let remaining: number = MAX_CHARS;
	let incompleteLines: number = 0;
	let additions: number = 0;
	let deletions: number = 0;

	/**
	 * 单行截取也要保留后续改动行，避免长上下文占满预览
	 * @param line 带行号的原始差异行
	 */
	function append(line: IPatchLine): void {
		if (remaining <= 0 || lines.length >= MAX_LINES) {
			incompleteLines++;
			return;
		}

		const limit: number = Math.min(remaining, 1_024);
		const clipped: boolean = line.text.length > limit;
		const text: string = clipped ? line.text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/u, "") + "…" : line.text;
		if (clipped) {
			incompleteLines++;
		}

		remaining -= text.length;
		lines.push({ ...line, text });
	}

	for (const hunk of patch.hunks) {
		let oldLine: number = hunk.oldStart;
		let newLine: number = hunk.newStart;
		const oldStart: number = hunk.oldLines === 0 ? oldLine - 1 : oldLine;
		const newStart: number = hunk.newLines === 0 ? newLine - 1 : newLine;
		append({ kind: "header", text: `@@ -${String(oldStart)},${String(hunk.oldLines)} ` +
			`+${String(newStart)},${String(hunk.newLines)} @@` });
		for (const text of hunk.lines) {
			if (text.startsWith("+")) {
				additions++;
				append({ kind: "addition", newLine: newLine++, text });
			} else if (text.startsWith("-")) {
				deletions++;
				append({ kind: "deletion", oldLine: oldLine++, text });
			} else if (text.startsWith(" ")) {
				append({ kind: "context", oldLine: oldLine++, newLine: newLine++, text });
			} else {
				append({ kind: "header", text });
			}
		}
	}

	return { lines, status: incompleteLines > 0 ? "truncated" : "complete", additions, deletions };
}

/**
 * 对特别大的文件和无法取得可靠行差异的文件只保留可核对的两端摘要
 * @param before 写入前的字节，新增时没有原文件
 * @param after 实际写入的字节，删除时没有新文件
 */
function compare(before: Uint8Array | undefined, after: Uint8Array | undefined): TPreview {
	const limited: TPreview = { status: "truncated", lines: [] };
	const binary: TPreview = { status: "binary", lines: [] };
	if (before?.includes(0) === true || after?.includes(0) === true) {
		return binary;
	}

	if ((before?.length ?? 0) > MAX_FILE_BYTES || (after?.length ?? 0) > MAX_FILE_BYTES) {
		return limited;
	}

	// 保留 BOM 和行尾，缺少换行或改变换行方式也属于实际字节变更
	const decoder: TextDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
	let original: string;
	let updated: string;
	try {
		original = decoder.decode(before);
		updated = decoder.decode(after);
	} catch {
		return binary;
	}

	if (tooManyLines(original) || tooManyLines(updated)) {
		return limited;
	}

	const patch: StructuredPatch | undefined = structuredPatch("", "", original, updated, "", "", {
		context: 2, maxEditLength: 2_048, timeout: 100,
	});
	return patch === undefined ? limited : preview(patch);
}

/**
 * 从提交端掌握的实际字节生成不可变证据，审阅和回放时不再读取工作树
 * @param beforePath 变更前的实际路径，新增时省略
 * @param afterPath 变更后的实际路径，删除时省略
 * @param before 提交前已核验的原始文件内容
 * @param after 实际写入的文件内容
 */
export function createPatchEvidence(
	beforePath: string | undefined, afterPath: string | undefined,
	before: Uint8Array | undefined, after: Uint8Array | undefined,
): IPatchEvidence {
	const kind: IPatchEvidence["kind"] = beforePath === undefined ? "add" :
		afterPath === undefined ? "delete" : beforePath === afterPath ? "update" : "move";
	return {
		kind,
		...(before === undefined ? {} : { beforePath, beforeDigest: patchDigest(before) }),
		...(after === undefined ? {} : { afterPath, afterDigest: patchDigest(after) }),
		...compare(before, after),
	};
}
