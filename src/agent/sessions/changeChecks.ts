import { randomUUID } from "node:crypto";
import { relative, sep } from "node:path";

import type { ExecutionSession } from "../execution/session.js";
import type { TExecutionResult } from "../execution/types.js";
import type { CheckLedger, TCheckStart } from "./checkLedger.js";
import type { ICheckRequest } from "./checkRequest.js";
import type { TSessionEventData } from "./events.js";
import type { IRecordedEffect } from "./recovery.js";
import {
	type TVerificationCheck, type TVerificationVersion, verificationCommand, verificationVersion,
} from "./verification.js";

export interface ICheckDecision {
	/** 已确认的改动及逐项验收状态 */
	readonly summary: string;
	/** 存在可操作的新增诊断且用户选择修正时，提供一次补丁机会 */
	readonly correction?: {
		/** 明确允许修正的工作区内路径 */
		readonly allowed: ReadonlySet<string>;
		/** 去重限量的本次新增错误 */
		readonly issues: readonly string[];
	};
}

export type TCheckAction = "verify" | "repair" | "refresh";

interface ICheckContext {
	/** 会话已有的执行边界，流程始终限制在工作区内 */
	readonly execution: ExecutionSession;
	/** 本次操作的轮次身份 */
	readonly turnId: string;
	/** 关联执行收据并保存版本 */
	readonly publish: (data: TSessionEventData) => void;
	/** 与模型步骤共用的预算和取消信号 */
	readonly signal: AbortSignal;
}

/**
 * 派发一次明确选定的命令，运行中的作业只等待结算，不重复启动
 * @param context 当前流程的执行边界
 * @param start 已落盘的命令范围及检查身份
 */
async function execute(context: ICheckContext, start: TCheckStart): Promise<TExecutionResult> {
	const { signal, execution }: ICheckContext = context;
	if (!start.before.complete) {
		return { status: "unavailable", message: start.before.reason ?? "缺少检查需要的完整版本" };
	}

	const result: TExecutionResult = await execution.execCommand({
		command: start.command, description: `verify-change ${start.phase} · ${start.check.kind}`,
		yieldTimeMs: 250, timeoutMs: 120_000,
	}, { abortSignal: signal, workspaceOnly: true, toolCallId: start.operationId });
	if (!("sessionId" in result) || (result.status !== "running" && result.status !== "stopping")) {
		return result;
	}

	const { sessionId }: typeof result = result;
	const settled: TExecutionResult = await execution.writeStdin({ sessionId, waitForExit: true, waitMs: 125_000 },
		{ abortSignal: signal, workspaceOnly: true });
	if (signal.aborted || settled.status === "running" || settled.status === "stopping") {
		// 只回收本流程拥有的作业，保留原有结算关系
		execution.stopExecution({ sessionId });
		return { status: "cancelled", message: signal.aborted ? "检查已取消" : "等待检查结算超时" };
	}

	return settled;
}

/**
 * 在同一检查定义上绑定执行前后快照，冷恢复不会再次调用此入口
 * @param context 本次模型轮次或手动重跑上下文
 * @param checks 用户选择的检查范围
 * @param phase 当前执行阶段
 */
export async function runChecks(
	context: ICheckContext, checks: readonly TVerificationCheck[], phase: TCheckStart["phase"],
): Promise<TExecutionResult> {
	const { turnId, execution, signal, publish }: ICheckContext = context;
	let result: TExecutionResult = { status: "unavailable", message: "未选定检查" };
	for (const check of checks) {
		signal.throwIfAborted();
		const before: TVerificationVersion = await verificationVersion(execution.workspaceRoot, check, signal);
		const operationId: string = randomUUID();
		const start: TCheckStart = {
			type: "check.started", turnId, operationId, phase, check, before, command: verificationCommand(check),
		};
		publish(start);
		result = await execute(context, start);
		const after: TVerificationVersion = signal.aborted ? { ...before, complete: false, reason: "检查已取消" }
			: await verificationVersion(execution.workspaceRoot, check, signal);
		publish({ type: "check.finished", turnId, operationId, after,
			...("sessionId" in result ? {} : { failure: result }) });
	}

	return result;
}

/**
 * 将本轮已写路径与验收结论分开，不能把执行入口成功当成任务成功
 * @param root 当前工作区真实根
 * @param request 用户选择的检查
 * @param ledger 最新版本核对后的收据
 * @param effects 本轮真实执行结果，按派发顺序排列
 * @param action 初次验收、修正后复验或仅重读版本
 */
export function checkDecision(
	root: string, request: ICheckRequest, ledger: CheckLedger, effects: Iterable<IRecordedEffect>, action: TCheckAction,
): ICheckDecision {
	const changed: Set<string> = new Set();
	const outside: Set<string> = new Set();
	const declared: Set<string> = new Set();
	const allowed: Set<string> = new Set();
	for (const file of request.checks[0]?.files ?? []) {
		declared.add(file.replaceAll("\\", "/"));
	}

	for (const { result } of effects) {
		if (result === undefined || !("applied" in result)) {
			continue;
		}

		for (const path of result.applied) {
			const local: string = relative(root, path).split(sep).join("/");
			changed.add(local);
			allowed.delete(local);
			if (!declared.has(local)) {
				outside.add(local);
			}
		}

		// 修正需要可核对的写后版本，缺少证据和已删除的路径不能进入允许列表
		for (const evidence of result.evidence ?? []) {
			if (evidence.afterPath !== undefined && evidence.afterDigest !== undefined) {
				const local: string = relative(root, evidence.afterPath).split(sep).join("/");
				if (declared.has(local)) {
					allowed.add(local);
				}
			}
		}
	}

	const lines: string[] = [
		"已确认的补丁路径 · " + (changed.size === 0 ? "无" : [...changed].join(", ").slice(0, 800)),
		"verify-change · " + (action === "repair" ? "修正后复验" : "所选范围"),
		...(outside.size === 0 ? [] : ["以下改动未纳入版本核对 · " + [...outside].join(", ").slice(0, 640)]),
		...ledger.lines(undefined, request.checks),
	];
	if (request.fix && action === "verify") {
		const issues: string[] = ledger.corrections(request.checks);
		if (issues.length > 0 && allowed.size > 0) {
			return { summary: lines.join("\n"), correction: { allowed, issues } };
		}

		lines.push("未自动修正 · 没有可归因的新增错误或本轮范围内的已写文件");
	}

	return { summary: lines.join("\n") };
}
