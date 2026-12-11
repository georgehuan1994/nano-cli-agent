import { z } from "zod";

import type { ILaunchRequest, TInputMode, TWriteScope } from "../execution/types.js";
import type { TTurnBudgetReason } from "../turnBudget.js";
import { type IRecordedEffect, type IRecordedTurn, type ISessionRecovery, unsettledEffect } from "./recovery.js";

export type TVerificationStatus = "running" | "passed" | "failed" | "spawn_failed" | "timed_out" |
	"cancelled" | "stopped" | "denied" | "unavailable" | "unverified";

export interface IVerificationEvidence {
	/** 可信执行记录的操作 ID */
	readonly operationId: string;
	/** 操作实际所属的轮次 ID */
	readonly turnId: string;
	/** 实际命令或包含解释器说明的源码 */
	readonly label: string;
	/** 后端实际使用的绝对工作目录 */
	readonly cwd: string;
	/** 启动所需的输入方式 */
	readonly inputMode: TInputMode;
	/** 实际执行的写入范围，用于复核重跑权限 */
	readonly scope?: TWriteScope;
	/** 当前有事实依据的执行状态 */
	readonly status: TVerificationStatus;
	/** 当前仍可由用户手动停止的后台作业 ID */
	readonly jobId?: string;
	/** 终端恢复之前已结算的运行 */
	readonly previousRun: boolean;
	/** 用户确认后独立执行的重新验证 */
	readonly attempt?: boolean;
	/** 实际结算或返回最终结果的 UTC 时间 */
	readonly endedAt?: string;
	/** 后端确实回报的退出码 */
	readonly exitCode?: number;
	/** 后端给出的失败或终止原因 */
	readonly reason?: string;
	/** 依照捕获顺序显示的有界日志 */
	readonly output: string;
	/** 日志存在有界截断或旧输出已过期 */
	readonly truncated: boolean;
	/** 此行可作为明确重跑的来源 */
	readonly canRerun: boolean;
}

export interface IReviewChange {
	/** 后端回报的实际文件路径 */
	readonly path: string;
	/** 补丁实际写入或冲突状态 */
	readonly state: "applied" | "conflict";
	/** 冲突的后端说明 */
	readonly message?: string;
}

export interface IReviewPending {
	/** 有执行意图但结果待核实的操作 */
	readonly operationId: string;
	/** 当前已确认的工具名 */
	readonly tool: string;
	/** 可用于核对现场的意图摘要 */
	readonly detail: string;
}

export interface IReviewTurn {
	/** 此概要所属的原始轮次 */
	readonly id: string;
	/** 发送时保存的用户原文 */
	readonly prompt: string;
	/** 终态用于提示当前轮是否已经完成 */
	readonly status?: "completed" | "failed" | "cancelled";
	/** 已耗尽的轮次预算种类，旧会话可能省略 */
	readonly budgetReason?: TTurnBudgetReason;
	/** 可确认已写入的路径与冲突 */
	readonly changes: readonly IReviewChange[];
	/** 原命令及附在本轮的重新验证记录 */
	readonly verifications: readonly IVerificationEvidence[];
	/** 仍需核对实际结果的操作 */
	readonly uncertain: readonly IReviewPending[];
}

export interface ISessionReview {
	/** 当前活动或最近一次模型轮次 */
	readonly current?: IReviewTurn;
	/** 当前轮之前的模型轮次 */
	readonly previous?: IReviewTurn;
	/** 恢复时首屏显示的最终轮次摘要 */
	readonly restored?: IReviewTurn;
}

const launchSchema: z.ZodType<ILaunchRequest> = z.object({
	workspaceRoot: z.string(), cwd: z.string(), description: z.string(), scope: z.enum(["host", "workspace"]),
	inputMode: z.enum(["none", "pipe", "pty"]), action: z.discriminatedUnion("kind", [
		z.object({ kind: z.literal("command"), command: z.string() }),
		z.object({ kind: z.literal("code"), language: z.enum(["javascript", "python"]), source: z.string() }),
	]),
});

/**
 * 提取日志中可信的有效启动请求，兼容缺少结构化目标的旧记录
 * @param effect 已确认工具边界提供的意图与结果
 */
export function verificationRequest(effect: IRecordedEffect): ILaunchRequest | undefined {
	const target: unknown = effect.target;
	if ((effect.tool !== "execCommand" && effect.tool !== "runCode") ||
		!(target instanceof Object) || !("request" in target) || !(target.request instanceof Object)) {
		return undefined;
	}

	const request: z.ZodSafeParseResult<ILaunchRequest> = launchSchema.safeParse(target.request);
	if (!request.success || request.data.action.kind !== (effect.tool === "execCommand" ? "command" : "code")) {
		return undefined;
	}

	return request.data;
}

/**
 * 根据已确认的进程结果推导审阅状态
 * @param raw 当前可确认的工具结果
 * @param live 操作仍可能在本进程交回结算
 */
function verificationStatus(raw: unknown, live: boolean): TVerificationStatus {
	if (!(raw instanceof Object) || !("status" in raw)) {
		return raw === undefined && live ? "running" : "unverified";
	}

	if (raw.status === "running" || raw.status === "stopping") {
		return live ? "running" : "unverified";
	}

	if (raw.status === "exited") {
		return !("exitCode" in raw) || typeof raw.exitCode !== "number" ? "unverified" :
			raw.exitCode === 0 ? "passed" : "failed";
	}

	if (raw.status === "timed_out" || raw.status === "stopped" || raw.status === "spawn_failed" ||
		raw.status === "cancelled" || raw.status === "denied") {
		return raw.status;
	}

	return "unavailable";
}

/**
 * 将作业日志转换成可展开的审阅正文
 * @param output 已到达的有界输出页，也可能是旧日志的未知值
 */
function verificationOutput(output: unknown): Pick<IVerificationEvidence, "output" | "truncated"> {
	if (!(output instanceof Object) || !("chunks" in output) || !Array.isArray(output.chunks)) {
		return { output: "", truncated: false };
	}

	const chunks: string[] = [];
	const outputChunks: readonly unknown[] = output.chunks;
	for (const chunk of outputChunks) {
		if (chunk instanceof Object && "text" in chunk && typeof chunk.text === "string") {
			chunks.push(chunk.text);
		}
	}

	return {
		output: chunks.join(""), truncated: ("truncated" in output && output.truncated === true) ||
			("expired" in output && output.expired === true),
	};
}

/**
 * 以作业结算优先生成单条验证证据
 * @param turn 实际发起操作的轮次
 * @param effect 操作结果及其可选结算
 * @param request 后端实际收到的命令或解释器请求
 * @param recovered 操作来自本次打开之前的日志
 * @param active 轮次仍在执行
 */
function verification(
	turn: IRecordedTurn, effect: IRecordedEffect, request: ILaunchRequest, recovered: boolean, active: boolean,
): IVerificationEvidence {
	const raw: unknown = effect.settlement ?? effect.result;
	const result: Partial<{ sessionId: string; output: unknown; exitCode: number; message: string }> =
		raw instanceof Object ? raw : {};
	const status: TVerificationStatus = verificationStatus(raw, !recovered && (active || raw !== undefined));
	const attempt: boolean = turn.rerunOf !== undefined;
	const endedAt: string | undefined = status === "running" || status === "unverified"
		? undefined : effect.settlementAt ?? effect.resultAt;
	const { action }: ILaunchRequest = request;
	return {
		operationId: effect.id, turnId: turn.id, cwd: request.cwd, inputMode: request.inputMode, scope: request.scope,
		label: action.kind === "command" ? action.command : `${action.language}\n${action.source}`,
		status, attempt, previousRun: recovered && endedAt !== undefined,
		...(status === "running" && typeof result.sessionId === "string" ? { jobId: result.sessionId } : {}),
		...(endedAt === undefined ? {} : { endedAt }),
		...(typeof result.exitCode === "number" ? { exitCode: result.exitCode } : {}),
		...(typeof result.message === "string" ? { reason: result.message } : {}),
		...verificationOutput(result.output),
		canRerun: !attempt && status !== "running" && status !== "unverified",
	};
}

/**
 * 只采纳工具确认写入的路径及实际冲突
 * @param effect 结构化补丁的操作事实
 */
function patchChanges(effect: IRecordedEffect): IReviewChange[] {
	const result: unknown = effect.result;
	if (effect.tool !== "applyPatch" || !(result instanceof Object)) {
		return [];
	}

	const changes: IReviewChange[] = [];
	if ("applied" in result && Array.isArray(result.applied)) {
		for (const path of result.applied) {
			if (typeof path === "string") {
				changes.push({ path, state: "applied" });
			}
		}
	}

	if ("conflicts" in result && Array.isArray(result.conflicts)) {
		const rawConflicts: readonly unknown[] = result.conflicts;
		for (const conflict of rawConflicts) {
			if (conflict instanceof Object && "path" in conflict && typeof conflict.path === "string") {
				const message: unknown = "message" in conflict ? conflict.message : undefined;
				changes.push({ path: conflict.path, state: "conflict", ...(typeof message === "string" ? { message } : {}) });
			}
		}
	}

	return changes;
}

/**
 * 定位可执行确认后重跑的原始请求
 * @param records 当前会话的执行事实
 * @param turnId 操作实际所属的轮次
 * @param operationId 用户明确选择的执行记录
 */
export function rerunRequest(
	records: ISessionRecovery, turnId: string, operationId: string,
): ILaunchRequest | undefined {
	for (const turn of records.turns) {
		if (turn.id === turnId && turn.rerunOf === undefined) {
			const effect: IRecordedEffect | undefined = turn.effects.get(operationId);
			return effect === undefined || unsettledEffect(effect) ? undefined : verificationRequest(effect);
		}
	}

	return undefined;
}

/**
 * 将当前与恢复时的事实折叠到同一份轮次概要
 * @param records 当前或恢复时已知的记录
 * @param restoredIds 本次打开前日志中的轮次编号
 * @param turn 要审阅的模型轮次
 * @param activeId 当前仍有可能报告结果的活动轮次
 */
function reviewTurn(
	records: ISessionRecovery, restoredIds: ReadonlySet<string>, turn: IRecordedTurn, activeId: string | undefined,
): IReviewTurn {
	const changes: IReviewChange[] = [];
	const verifications: IVerificationEvidence[] = [];
	const uncertain: IReviewPending[] = [];
	for (const related of records.turns) {
		if (related !== turn && related.rerunOf?.turnId !== turn.id) {
			continue;
		}

		const recovered: boolean = restoredIds.has(related.id);
		const active: boolean = related.id === activeId;
		for (const effect of related.effects.values()) {
			changes.push(...patchChanges(effect));
			const request: ILaunchRequest | undefined = verificationRequest(effect);
			const evidence: IVerificationEvidence | undefined = request === undefined ? undefined :
					verification(related, effect, request, recovered, active);
			if (evidence !== undefined) {
				verifications.push(evidence);
			}

			if (evidence?.status === "unverified" || (evidence === undefined && !active && unsettledEffect(effect))) {
				const detail: string = evidence?.label ?? JSON.stringify(effect.target ?? "");
				uncertain.push({ operationId: effect.id, tool: effect.tool, detail: detail.slice(0, 1_200) });
			}
		}

		if (related.rerunOf !== undefined && related.effects.size === 0) {
			const source: IRecordedEffect | undefined = turn.effects.get(related.rerunOf.operationId);
			const request: ILaunchRequest | undefined = source === undefined ? undefined : verificationRequest(source);
			if (request !== undefined) {
				const evidence: IVerificationEvidence = verification(related, {
					id: related.id, tool: source?.tool ?? "execCommand", target: source?.target,
					result: related.finish?.rerunFailure,
					...(related.finishAt === undefined ? {} : { resultAt: related.finishAt }),
				}, request, recovered, active);
				verifications.push(evidence);
				if (evidence.status === "unverified") {
					uncertain.push({ operationId: related.id, tool: source?.tool ?? "execCommand", detail: evidence.label });
				}
			}
		}
	}

	return {
		id: turn.id, prompt: turn.prompt, changes, verifications, uncertain,
		...(turn.finish === undefined ? {} : { status: turn.finish.status }),
		...(turn.finish?.budget?.reason === undefined ? {} : { budgetReason: turn.finish.budget.reason }),
	};
}

/**
 * 选出最近两个模型轮次及恢复首屏需要的同源摘要
 * @param records 当前会话记录
 * @param restoredIds 本次启动时已经存在的轮次
 * @param activeId 当前活动轮次编号
 */
export function sessionReview(
	records: ISessionRecovery, restoredIds: ReadonlySet<string>, activeId: string | undefined,
): ISessionReview {
	let newest: IRecordedTurn | undefined;
	let previous: IRecordedTurn | undefined;
	let restored: IRecordedTurn | undefined;
	for (const turn of records.turns) {
		if (turn.rerunOf === undefined) {
			previous = newest;
			newest = turn;
			if (restoredIds.has(turn.id)) {
				restored = turn;
			}
		}
	}

	const current: IReviewTurn | undefined = newest === undefined ? undefined :
			reviewTurn(records, restoredIds, newest, activeId);
	return {
		...(current === undefined ? {} : { current }),
		...(previous === undefined ? {} : { previous: reviewTurn(records, restoredIds, previous, activeId) }),
		...(restored === undefined ? {} : { restored: restored === newest && current !== undefined ? current :
				reviewTurn(records, restoredIds, restored, activeId) }),
	};
}
