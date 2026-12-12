import type {
	IExecutionOutputPage, IExecutionReport, ILaunchRequest, TInputMode, TRecordedExecutionResult, TWriteScope,
} from "../execution/types.js";
import type { TTurnBudgetReason } from "../turnBudget.js";
import type { ICheckSummary } from "./checkLedger.js";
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
	readonly state: "applied" | "conflict" | "unapplied" | "uncertain";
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
	/** 仅预算耗尽时记录对应的限制 */
	readonly budgetReason?: TTurnBudgetReason;
	/** 可确认已写入的路径与冲突 */
	readonly changes: readonly IReviewChange[];
	/** 按该轮首尾摘要归并的结构化写入，不包含其他工作树变动 */
	readonly netChanges?: readonly string[];
	/** 不足以覆盖所有修改时的具体原因 */
	readonly limitations?: readonly string[];
	/** 原命令及附在本轮的重新验证记录 */
	readonly verifications: readonly IVerificationEvidence[];
	/** 仍需核对实际结果的操作 */
	readonly uncertain: readonly IReviewPending[];
}

export interface ISessionReview {
	/** 供轮次摘要按操作关联的结构化状态，不从命令文字推断 */
	readonly checkSummaries?: readonly ICheckSummary[];
	/** 独立于命令退出码的当前验收结果，包含覆盖版本和操作引用 */
	readonly checks?: readonly string[] | undefined;
	/** 当前活动或最近一次模型轮次 */
	readonly current?: IReviewTurn;
	/** 当前轮之前的模型轮次 */
	readonly previous?: IReviewTurn;
	/** 恢复时首屏显示的最终轮次摘要 */
	readonly restored?: IReviewTurn;
}

/**
 * 仅执行入口的意图携带已通过会话校验的实际启动请求
 * @param effect 已确认工具边界提供的意图与结果
 */
export function verificationRequest(effect: IRecordedEffect): ILaunchRequest | undefined {
	return "request" in effect.target ? effect.target.request : undefined;
}

/**
 * 根据已确认的进程结果推导审阅状态
 * @param raw 当前可确认的工具结果
 * @param live 操作仍可能在本进程交回结算
 */
function verificationStatus(raw: TRecordedExecutionResult | undefined, live: boolean): TVerificationStatus {
	if (raw === undefined || raw.status === "running" || raw.status === "stopping") {
		return live ? "running" : "unverified";
	}

	if (raw.status === "exited") {
		return raw.exitCode === undefined ? "unverified" : raw.exitCode === 0 ? "passed" : "failed";
	}

	if (raw.status === "timed_out" || raw.status === "stopped" || raw.status === "spawn_failed" ||
		raw.status === "cancelled" || raw.status === "denied") {
		return raw.status;
	}

	return "unavailable";
}

/**
 * 将作业日志转换成可展开的审阅正文
 * @param output 作业的有界输出页，启动前被拒绝或仍无收据时为空
 */
function verificationOutput(output?: IExecutionOutputPage): Pick<IVerificationEvidence, "output" | "truncated"> {
	if (output === undefined) {
		return { output: "", truncated: false };
	}

	const chunks: string[] = [];
	for (const chunk of output.chunks) {
		chunks.push(chunk.text);
	}

	return { output: chunks.join(""), truncated: output.truncated || output.expired };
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
	const raw: TRecordedExecutionResult | undefined = effect.settlement ?? effect.result;
	const job: IExecutionReport | undefined = raw !== undefined && "sessionId" in raw ? raw : undefined;
	const reason: string | undefined = raw !== undefined && "message" in raw ? raw.message : undefined;
	const status: TVerificationStatus = verificationStatus(raw, !recovered && (active || raw !== undefined));
	const attempt: boolean = turn.rerunOf !== undefined;
	const endedAt: string | undefined = status === "running" || status === "unverified"
		? undefined : effect.settlementAt ?? effect.resultAt;
	const { action }: ILaunchRequest = request;
	return {
		operationId: effect.id, turnId: turn.id, cwd: request.cwd, inputMode: request.inputMode, scope: request.scope,
		label: action.kind === "command" ? action.command : `${action.language}\n${action.source}`,
		status, attempt, previousRun: recovered && endedAt !== undefined,
		...(status === "running" && job !== undefined ? { jobId: job.sessionId } : {}),
		...(endedAt === undefined ? {} : { endedAt }),
		...(job?.exitCode === undefined ? {} : { exitCode: job.exitCode }),
		...(reason === undefined ? {} : { reason }),
		...verificationOutput(job?.output),
		canRerun: !attempt && status !== "running" && status !== "unverified",
	};
}

/**
 * 只采纳工具确认写入的路径及实际冲突
 * @param effect 结构化补丁的操作事实
 */
function patchChanges(effect: IRecordedEffect): IReviewChange[] {
	const result: TRecordedExecutionResult | undefined = effect.result;
	if (effect.target.tool !== "applyPatch" || result === undefined || !("applied" in result)) {
		return [];
	}

	const changes: IReviewChange[] = [];
	for (const path of result.applied) {
		changes.push({ path, state: "applied" });
	}

	const conflicts: Set<string> = new Set();
	for (const { path, message } of result.conflicts) {
		changes.push({ path, state: "conflict", message });
		conflicts.add(path);
	}

	for (const path of result.unapplied ?? []) {
		if (!conflicts.has(path)) {
			changes.push({ path, state: "unapplied" });
		}
	}

	for (const path of result.uncertain ?? []) {
		changes.push({ path, state: "uncertain" });
	}

	return changes;
}

interface IFileDelta {
	/** 第一次写入前的内容摘要，新增时不存在 */
	readonly initial: string | undefined;
	/** 最后一次写入的内容摘要，删除时不存在 */
	latest: string | undefined;
}

/**
 * 按路径验证每次提交的两端摘要，移动在原路径和新路径分别计入一次
 * @param turn 只归并原始模型轮次的副作用
 */
function netChanges(turn: IRecordedTurn): Pick<IReviewTurn, "netChanges" | "limitations"> {
	const changes: Map<string, IFileDelta> = new Map();
	const excluded: Set<string> = new Set();
	const limitations: Set<string> = new Set();

	/**
	 * 两次补丁间若发生外部编辑，无法将首尾变化全部归因于补丁
	 * @param path 本次提交的实际目标
	 * @param before 修改前摘要或缺失
	 * @param after 修改后摘要或缺失
	 */
	function record(path: string, before: string | undefined, after: string | undefined): void {
		const entry: IFileDelta | undefined = changes.get(path);
		if (entry === undefined) {
			changes.set(path, { initial: before, latest: after });
		} else if (entry.latest === before) {
			entry.latest = after;
		} else {
			excluded.add(path);
			limitations.add("补丁间版本不连续");
		}
	}

	for (const effect of turn.effects.values()) {
		if (effect.target.tool !== "applyPatch") {
			limitations.add("未覆盖命令或作业可能产生的修改");
			continue;
		}

		const result: TRecordedExecutionResult | undefined = effect.result;
		if (result === undefined || !("applied" in result)) {
			if (unsettledEffect(effect)) {
				limitations.add("补丁缺少最终收据");
			}

			continue;
		}

		const missing: Set<string> = new Set(result.applied);
		for (const proof of result.evidence ?? []) {
			const { beforePath, afterPath, beforeDigest, afterDigest }: typeof proof = proof;
			if (beforePath !== undefined) {
				record(beforePath, beforeDigest, afterPath === beforePath ? afterDigest : undefined);
				missing.delete(beforePath);
			}

			if (afterPath !== undefined && afterPath !== beforePath) {
				record(afterPath, undefined, afterDigest);
				missing.delete(afterPath);
			}
		}

		for (const path of missing) {
			excluded.add(path);
			limitations.add("部分已写路径缺少差异证据");
		}

		for (const path of result.uncertain ?? []) {
			excluded.add(path);
			limitations.add("部分路径仍待核实");
		}
	}

	const paths: string[] = [];
	for (const [path, entry] of changes) {
		if (!excluded.has(path) && entry.initial !== entry.latest) {
			paths.push(path);
		}
	}

	return { netChanges: paths, limitations: [...limitations] };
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

			const result: TRecordedExecutionResult | undefined = effect.result;
			if (effect.target.tool === "applyPatch" && result !== undefined && "applied" in result &&
				(result.uncertain?.length ?? 0) > 0) {
				uncertain.push({ operationId: effect.id, tool: effect.target.tool,
					detail: JSON.stringify(result.uncertain).slice(0, 1_200) });
			} else if (evidence?.status === "unverified" || (evidence === undefined && !active && unsettledEffect(effect))) {
				const detail: string = evidence?.label ?? JSON.stringify(effect.target);
				uncertain.push({ operationId: effect.id, tool: effect.target.tool, detail: detail.slice(0, 1_200) });
			}
		}

		if (related.rerunOf !== undefined && related.effects.size === 0) {
			const source: IRecordedEffect | undefined = turn.effects.get(related.rerunOf.operationId);
			if (source !== undefined && "request" in source.target) {
				// 人工重跑在启动前被拒绝时，意图来自原命令，结果只取本次重跑的失败原因
				const evidence: IVerificationEvidence = verification(related, {
					id: related.id, target: source.target,
					...(related.finish?.rerunFailure === undefined ? {} : { result: related.finish.rerunFailure }),
					...(related.finishAt === undefined ? {} : { resultAt: related.finishAt }),
				}, source.target.request, recovered, active);
				verifications.push(evidence);
				if (evidence.status === "unverified") {
					uncertain.push({ operationId: related.id, tool: source.target.tool, detail: evidence.label });
				}
			}
		}
	}

	return {
		id: turn.id, prompt: turn.prompt, changes, verifications, uncertain, ...netChanges(turn),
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
