import type { IExecutionReport, ILaunchRequest } from "../execution/types.js";
import type { ICallSummary } from "../modelRequests.js";
import type { TSessionEventData } from "./events.js";

/**
 * 为会话测试构造当前协议的已接纳输入
 * @param turnId 本轮唯一编号
 * @param prompt 测试用户的原始输入
 */
export function modelStart(turnId: string, prompt: string): Extract<TSessionEventData, { type: "turn.started" }> {
	return {
		type: "turn.started", turnId, prompt, inputId: "input-" + turnId,
		model: { modelName: "fixture", provider: "openai-compatible", apiType: "chat-completions",
			deepseekChat: false, webSearch: false, reasoningEffort: "medium" },
	};
}

/**
 * 为同一步骤内的测试调用构造请求记录，成功轮次由用例补充实际历史
 * @param turnId 调用所属轮次
 * @param text 向用户显示的结束说明
 * @param status 本轮实际结果
 * @param calls 按声明顺序排列的首批调用，未发送请求时省略
 */
export function modelFinish(
	turnId: string, text: string, status: "completed" | "failed" | "cancelled" = "failed",
	calls?: readonly ICallSummary[],
): Extract<TSessionEventData, { type: "turn.finished" }> {
	return {
		type: "turn.finished", turnId, status, text,
		budget: { requests: calls === undefined ? 0 : 1, activeMs: 1, approvalWaitMs: 0 },
		attempts: calls === undefined ? [] : [
			{ stepId: 1, attemptId: 1, kind: "model", waitMs: 0, calls: [...calls], finishReason: "tool-calls" },
		],
	};
}

/**
 * 为重跑与历史回放提供完整的进程收据
 * @param request 实际通过授权的启动参数
 * @param sessionId 测试作业编号
 * @param exitCode 省略表示进程仍在运行
 */
export function jobReport(request: ILaunchRequest, sessionId: string, exitCode?: number): IExecutionReport {
	return {
		sessionId, cwd: request.cwd, scope: request.scope, description: request.description, inputMode: request.inputMode,
		startedAt: 1, startCursor: 0, endCursor: 0, durationMs: 15.5,
		...(exitCode === undefined ? { status: "running" } : { status: "exited", exitCode }),
		output: { startCursor: 0, nextCursor: 0, endCursor: 0, expired: false, truncated: false, chunks: [] },
	};
}
