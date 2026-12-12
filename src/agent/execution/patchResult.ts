import { z } from "zod";

import { createPatchEvidence, type IPatchEvidence, patchEvidenceSchema } from "./patchEvidence.js";
import type { TTextPatch } from "./patchText.js";
import type { IPatchConflict, TApplyPatchResult, TPatchReason } from "./types.js";

export type TPatchReceipt = Extract<TApplyPatchResult, { status: "applied" | "conflict" }>;

export interface IPatchTarget {
	/** 预检时确认的文件或创建目标 */
	readonly path: string;
	/** 移动到的实际路径 */
	readonly target?: string | undefined;
}

const hints: Readonly<Record<TPatchReason, string>> = {
	read_changed: "用 readFile 重读已变化的文件并保留外部改动，再重新构造补丁。",
	changed: "提交前目标发生变化，用 readFile 复核后只修正剩余目标。",
	not_found: "用 findFiles 定位实际文件或确认父目录。",
	already_exists: "先用 readFile 核实已有内容，不要覆盖或重复创建。",
	ambiguous: "补足能唯一定位的上下文，或改用唯一的 @@ 锚点。",
	context: "重读失败段附近的原文，保留原有缩进和空格。",
	binary: "此目标无法按 UTF-8 文本更新，不要重试相同补丁。",
	denied: "目标受到权限或路径限制，停止重复申请相同操作。",
	cancelled: "保留已确认的写入，等待用户继续。",
	unconfirmed: "先核对工作树和文件内容，不要重放整批补丁。",
	invalid: "检查路径与补丁格式，先核对磁盘，再只处理未完成的部分。",
};

const pathSchema: z.ZodString = z.string().min(1);
const conflictSchema: z.ZodType<IPatchConflict> = z.strictObject({
	path: pathSchema, message: z.string(), phase: z.enum(["preflight", "commit"]).optional(),
	reason: z.enum(["read_changed", "changed", "not_found", "already_exists", "ambiguous", "context",
		"binary", "denied", "cancelled", "unconfirmed", "invalid"]).optional(),
	hint: z.string().optional(), hunk: z.int().positive().optional(),
	expectedDigest: z.hex().length(64).optional(), actualDigest: z.hex().length(64).optional(),
});

/**
 * 不允许将未确认或重复的路径记成已落盘的证据
 * @param result 日志或写入进程传回的补丁收据
 */
function consistent(result: TPatchReceipt): boolean {
	const paths: string[] = [...result.applied, ...result.unapplied ?? [], ...result.uncertain ?? []];
	if (new Set(paths).size !== paths.length || (result.status === "applied" &&
		(result.applied.length === 0 || result.conflicts.length !== 0 || result.applied.length !== paths.length))) {
		return false;
	}

	const confirmed: Set<string> = new Set(result.applied);
	for (const change of result.evidence ?? []) {
		for (const path of new Set([change.beforePath, change.afterPath])) {
			if (path !== undefined && !confirmed.delete(path)) {
				return false;
			}
		}
	}

	return true;
}

export const patchResultSchema: z.ZodType<TPatchReceipt> = z.strictObject({
	status: z.enum(["applied", "conflict"]), applied: z.array(pathSchema),
	conflicts: z.array(conflictSchema), unapplied: z.array(pathSchema).optional(),
	uncertain: z.array(pathSchema).optional(), evidence: z.array(patchEvidenceSchema).optional(),
}).refine(consistent);

/**
 * 实时提交和冷恢复都只用真实写入证据推进版本，冲突不能替代模型重读
 * @param versions 当前会话的已知文件内容摘要
 * @param result 对应操作的提交收据
 */
export function applyPatchVersions(versions: Map<string, string>, result: TPatchReceipt): void {
	for (const confirmed of result.evidence ?? []) {
		if (confirmed.beforePath !== undefined) {
			versions.delete(confirmed.beforePath);
		}

		if (confirmed.afterPath !== undefined && confirmed.afterDigest !== undefined) {
			versions.set(confirmed.afterPath, confirmed.afterDigest);
		}
	}
}

export class PatchFailure extends Error {
	/** 后端已识别的稳定原因 */
	public readonly reason: TPatchReason;
	/** 失败段或冲突的两端摘要 */
	public readonly details: Pick<IPatchConflict, "hunk" | "expectedDigest" | "actualDigest">;

	/**
	 * 在预检或提交中向外传递结构化错误，不依赖诊断文案推断类别
	 * @param reason 可指导下一步动作的原因
	 * @param message 失败说明
	 * @param details 发生冲突的段号或具体版本
	 */
	public constructor(
		reason: TPatchReason, message: string,
		details: Pick<IPatchConflict, "hunk" | "expectedDigest" | "actualDigest"> = {},
	) {
		super(message);
		this.reason = reason;
		this.details = details;
	}
}

/**
 * 根据两个平台原生的错误标识还原可操作的反馈
 * @param error Windows 文件错误或 Linux 系统调用错误
 */
function nativeReason(error: unknown): TPatchReason {
	const code: unknown = error instanceof Error && "code" in error ? error.code : undefined;
	if (code === "ENOENT" || code === 2 || code === 3) {
		return "not_found";
	}

	if (code === "EEXIST" || code === 80 || code === 183) {
		return "already_exists";
	}

	if (code === "EACCES" || code === "EPERM" || code === "ELOOP" || code === 5 || code === 32) {
		return "denied";
	}

	return "invalid";
}

/**
 * 给冲突绑定实际阶段、补丁位置和下一步建议
 * @param path 受影响的目标
 * @param phase 零写预检或正式提交
 * @param error 由具体操作抛出的错误
 */
export function patchConflict(path: string, phase: "preflight" | "commit", error: unknown): IPatchConflict {
	const reason: TPatchReason = error instanceof PatchFailure ? error.reason : nativeReason(error);
	return {
		path, phase, reason, hint: hints[reason], message: error instanceof Error ? error.message : "补丁失败。",
		...(error instanceof PatchFailure ? error.details : {}),
	};
}

/**
 * 在模型读文件和预检之间，以及预检和写入之间分别核对版本
 * @param expectedDigest 最近一次可靠读取或预检时的摘要
 * @param actualDigest 当前核验的全文件摘要
 * @param changedIdentity 即使字节相同，提交前更换对象也不得写入
 */
export function verifyPatchVersion(
	expectedDigest: string | undefined, actualDigest: string, changedIdentity?: boolean,
): void {
	if (changedIdentity === true || expectedDigest !== undefined && expectedDigest !== actualDigest) {
		const read: boolean = changedIdentity === undefined;
		throw new PatchFailure(read ? "read_changed" : "changed",
			read ? "文件自模型读取以来发生变化。" : "文件自补丁预检以来发生变化。",
			{ expectedDigest, actualDigest });
	}
}

/**
 * 预检阶段没有任何落盘，包含未发生冲突但被整批跳过的目标
 * @param edits 原始目标与移动路径
 * @param conflicts 所有预检报错
 */
export function preflightFailure(edits: readonly TTextPatch[], conflicts: IPatchConflict[]): TPatchReceipt {
	const unapplied: Set<string> = new Set();
	for (const edit of edits) {
		unapplied.add(edit.path);
		if (edit.kind === "update" && edit.moveTo !== undefined) {
			unapplied.add(edit.moveTo);
		}
	}

	return { status: "conflict", applied: [], conflicts, unapplied: [...unapplied], uncertain: [], evidence: [] };
}

/**
 * 展开单个变更对应的全部实际文件名
 * @param change 经过核验的一次新增、更新、移动或删除
 */
function targets(change: IPatchTarget): string[] {
	return change.target === undefined ? [change.path] : [change.path, change.target];
}

/**
 * 计划已交给执行进程，但传输或回执损坏，不能推断哪些路径落盘
 * @param changes 交给写入进程的完整计划
 * @param message 传输失败的说明
 */
export function uncertainPatch(changes: readonly IPatchTarget[], message: string): TPatchReceipt {
	const paths: string[] = changes.flatMap(targets);
	const error: PatchFailure = new PatchFailure("unconfirmed", message);
	const conflicts: IPatchConflict[] = [];
	for (const change of changes) {
		conflicts.push(patchConflict(change.path, "commit", error));
	}

	return { status: "conflict", applied: [], conflicts, uncertain: paths, unapplied: [], evidence: [] };
}

/** 两个平台在实际写入点汇总已确认部分，并独立记录可能已被修改的文件 */
export class PatchReceipt {
	readonly #applied: Set<string> = new Set();
	readonly #uncertain: Set<string> = new Set();
	readonly #evidence: IPatchEvidence[] = [];
	#remaining: number = 256 * 1024;

	/**
	 * 在路径已变化但尚未确认其最终内容时登记
	 * @param path 写入或创建中的文件路径
	 */
	public pending(path: string): void {
		this.#uncertain.add(path);
	}

	/**
	 * 只使用提交时核验过的字节，禁止后续重新读取当前工作树来补全历史
	 * @param beforePath 原路径，新增时省略
	 * @param afterPath 当前路径，删除时省略
	 * @param before 写入前的内容
	 * @param after 已经提交的内容
	 */
	public confirm(
		beforePath: string | undefined, afterPath: string | undefined,
		before: Buffer | undefined, after: Buffer | undefined,
	): void {
		for (const path of [beforePath, afterPath]) {
			if (path !== undefined) {
				this.#uncertain.delete(path);
				this.#applied.add(path);
			}
		}

		if (this.#remaining <= 0) {
			return;
		}

		const item: IPatchEvidence = createPatchEvidence(beforePath, afterPath, before, after);
		this.#remaining -= Buffer.byteLength(JSON.stringify(item));
		if (this.#remaining >= 0) {
			this.#evidence.push(item);
		}
	}

	/**
	 * 将尚未完成的路径与执行期冲突绑定，后续目标独立列出
	 * @param changes 执行前冻结的目标
	 * @param conflicts 已发生的冲突或取消
	 */
	public finish(changes: readonly IPatchTarget[], conflicts: IPatchConflict[]): TPatchReceipt {
		const unapplied: string[] = [];
		for (const path of changes.flatMap(targets)) {
			if (!this.#applied.has(path) && !this.#uncertain.has(path)) {
				unapplied.push(path);
			}
		}

		return {
			status: conflicts.length > 0 || unapplied.length > 0 || this.#uncertain.size > 0 ? "conflict" : "applied",
			applied: [...this.#applied], unapplied, uncertain: [...this.#uncertain], conflicts, evidence: this.#evidence,
		};
	}
}

/**
 * 按冻结顺序逐个提交，不再派发取消之后的目标
 * @param changes 各平台已预检的具体写入计划
 * @param signal 此次批准写入的有效期
 * @param commit 平台专属的复验及单文件写入
 */
export async function commitPatch<TChange extends IPatchTarget>(
	changes: readonly TChange[], signal: AbortSignal,
	commit: (change: TChange, signal: AbortSignal, receipt: PatchReceipt) => Promise<void>,
): Promise<TApplyPatchResult> {
	/** 提交可能让出事件循环，每次检查都以当前授权为准 */
	function cancelled(): boolean {
		return signal.aborted;
	}

	if (cancelled()) {
		return { status: "cancelled", message: "补丁已取消，未开始写入。" };
	}

	const receipt: PatchReceipt = new PatchReceipt();
	const conflicts: IPatchConflict[] = [];
	for (const change of changes) {
		try {
			signal.throwIfAborted();
			await commit(change, signal, receipt);
		} catch (error) {
			const reason: unknown = cancelled()
				? new PatchFailure("cancelled", "补丁已取消，保留已经提交的变更。") : error;
			conflicts.push(patchConflict(change.path, "commit", reason));
			if (cancelled()) {
				break;
			}
		}
	}

	return receipt.finish(changes, conflicts);
}
