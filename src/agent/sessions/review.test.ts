import assert from "node:assert/strict";
import { test } from "node:test";

import type { IExecutionReport, ILaunchRequest, TExecutionIntent } from "../execution/types.js";
import type { ICallReference } from "../modelRequests.js";
import { jobReport, modelFinish, modelStart } from "./eventFixtures.js";
import {
	type ISessionEvent, type IVerificationSource, SESSION_FORMAT_VERSION, type TSessionEventData,
} from "./events.js";
import { type ISessionRecovery, recoverSession } from "./recovery.js";
import { type ISessionReview, rerunRequest, sessionReview } from "./review.js";
import { ConversationTimeline } from "./timeline.js";

const request: ILaunchRequest = {
	workspaceRoot: process.cwd(), cwd: process.cwd(), description: "核对结果", scope: "workspace",
	inputMode: "none", action: { kind: "command", command: "verify" },
};
const target: TExecutionIntent = { tool: "execCommand", request };
const call: ICallReference = { stepId: 1, attemptId: 1, index: 0, toolCallId: "check" };

/** 只允许模型已声明的调用占用时间线位置，缺失或错配的意图都不能补出命令行 */
function requireCallPosition(): void {
	const view: ConversationTimeline = new ConversationTimeline();
	view.record(modelStart("turn", "检查项目"));
	view.record({ type: "operation.started", turnId: "turn", operationId: "orphan", target, call });
	assert.equal(view.items.length, 1);
	view.record({ type: "tool.started", turnId: "turn", tool: target.tool, call, target: "verify", input: "检查" });
	view.record({ type: "operation.started", turnId: "turn", operationId: "mismatch", target,
		call: { ...call, toolCallId: "other" } });
	assert.equal(view.hasOperation("turn", call), false);
	view.record({ type: "operation.started", turnId: "turn", operationId: "real", target, call });
	assert.equal(view.hasOperation("turn", call), true);
	assert.equal(view.items.length, 2);
	assert.partialDeepStrictEqual(view.items[1], { role: "tool", operationId: "real" });
}

/** 重新验证的结果只追加到审阅区，保留原调用、原结果及其可重跑依据 */
function reviewManualVerification(): void {
	const events: ISessionEvent[] = [];
	/**
	 * 为同一会话中的主轮次与人工重跑构造按序持久化的记录
	 * @param data 当前格式的会话事实
	 */
	function append(data: TSessionEventData): void {
		events.push({ version: SESSION_FORMAT_VERSION, sessionId: "fixture", seq: events.length + 1,
			at: new Date(events.length).toISOString(), data });
	}

	const original: IExecutionReport = jobReport(request, "first", 7);
	original.output.chunks.push({ channel: "stderr", text: "失败原因" }, { channel: "stdout", text: "摘要" });
	original.output.expired = true;
	const rerunOf: IVerificationSource = { turnId: "turn", operationId: "command" };
	append({ type: "session.created", workspace: { executionRoot: request.workspaceRoot } });
	append(modelStart("turn", "检查项目"));
	append({ type: "tool.started", turnId: "turn", tool: target.tool, call, input: "检查", target: "verify" });
	append({ type: "operation.started", ...rerunOf, target, call });
	append({ type: "operation.finished", ...rerunOf, result: jobReport(request, "first") });
	append({ type: "job.finished", ...rerunOf, result: original });
	append(modelFinish("turn", "网关断开", "failed", [{ toolName: target.tool, toolCallId: call.toolCallId }]));
	append({ type: "turn.started", turnId: "manual", prompt: "重新验证", rerunOf });
	append({ type: "operation.started", turnId: "manual", operationId: "rerun", target });
	append({ type: "operation.finished", turnId: "manual", operationId: "rerun", result: jobReport(request, "next") });
	append({ type: "turn.finished", turnId: "manual", status: "completed", text: "已启动" });
	append({ type: "job.finished", turnId: "manual", operationId: "rerun", result: jobReport(request, "next", 0) });

	const view: ConversationTimeline = new ConversationTimeline(events);
	assert.equal(view.items.length, 3);
	assert.partialDeepStrictEqual(view.items[1], { role: "tool", receipt: { state: "failed", exitCode: 7 } });
	const recovery: ISessionRecovery = recoverSession(events);
	const review: ISessionReview = sessionReview(recovery, new Set(["turn", "manual"]), undefined);
	assert.partialDeepStrictEqual(review.restored?.verifications, [
		{ status: "failed", exitCode: 7, output: "失败原因摘要", truncated: true, canRerun: true },
		{ status: "passed", attempt: true, exitCode: 0, canRerun: false },
	]);
	assert.deepEqual(rerunRequest(recovery, "turn", "command"), request);
	assert.equal(rerunRequest(recovery, "manual", "rerun"), undefined);
}

void test("ConversationTimeline 仅用 tool.started 中的匹配调用关联执行意图", requireCallPosition);
void test("sessionReview 区分原命令与人工重跑，重开后时间线保留原退出码", reviewManualVerification);
