import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { createPatchEvidence, type IPatchEvidence } from "../execution/patchEvidence.js";
import type { TPatchReceipt } from "../execution/patchResult.js";
import type { IExecutionReport, ILaunchRequest, TExecutionIntent } from "../execution/types.js";
import type { ICallReference } from "../modelRequests.js";
import { jobReport, modelFinish, modelStart } from "./eventFixtures.js";
import {
	type ISessionEvent, type IVerificationSource, SESSION_FORMAT_VERSION, type TSessionEventData,
} from "./events.js";
import { type ISessionRecovery, recoverSession } from "./recovery.js";
import { type ISessionReview, rerunRequest, sessionReview } from "./review.js";
import { type ISessionJournal, type ISessionWorkspace, SessionStore } from "./store.js";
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

/** 一次修改及其撤销保留为两条独立行，重开时即使当前磁盘已变仍展示原始证据 */
async function restorePatchEvidence(): Promise<void> {
	const root: string = await realpath(await mkdtemp(join(tmpdir(), "nca-review-proof-")));
	const store: SessionStore = new SessionStore(join(root, "state"));
	const path: string = join(root, "one.txt");
	const other: string = join(root, "two.txt");
	const before: Buffer = Buffer.from("初始版本\n");
	const after: Buffer = Buffer.from("中间版本\n");
	const workspace: ISessionWorkspace = { executionRoot: root };
	let writer: ISessionJournal | undefined;
	let reader: ISessionJournal | undefined;
	try {
		await writeFile(path, before);
		writer = await store.create(workspace);
		const turnId: string = "turn";
		writer.append(modelStart(turnId, "改动文件再复原"));
		for (const [index, operationId] of ["edit", "undo"].entries()) {
			const source: ICallReference = { ...call, index, toolCallId: operationId };
			writer.append({ type: "tool.started", turnId, call: source, tool: "applyPatch", input: "请求内容", target: path });
			writer.append({ type: "operation.started", turnId, operationId, call: source,
				target: { tool: "applyPatch", scope: "workspace", paths: index === 0 ? [path, other] : [path] } });
			const original: Buffer = await readFile(path);
			await writeFile(path, index === 0 ? after : before);
			const proof: IPatchEvidence = createPatchEvidence(path, path, original, await readFile(path));
			const result: TPatchReceipt = {
				status: index === 0 ? "conflict" : "applied", applied: [path], evidence: [proof],
				conflicts: index === 0 ? [{ path: other, phase: "commit", reason: "changed", message: "文件已变化" }] : [],
				unapplied: index === 0 ? [other] : [],
			};
			writer.append({ type: "operation.finished", turnId, operationId, result });
		}

		writer.append(modelFinish(turnId, "停止", "cancelled", [
			{ toolCallId: "edit", toolName: "applyPatch" }, { toolCallId: "undo", toolName: "applyPatch" },
		]));
		const live: ConversationTimeline = new ConversationTimeline(writer.events);
		await writer.close();
		await writeFile(path, "用户后续编辑\n");
		reader = await store.open(workspace, writer.id);
		const replay: ConversationTimeline = new ConversationTimeline(reader.events);
		assert.deepEqual(replay.items, live.items);
		assert.equal(replay.items.length, 4);
		const first: typeof replay.items[number] | undefined = replay.items[1];
		const second: typeof replay.items[number] | undefined = replay.items[2];
		assert.ok(first?.role === "tool" && second?.role === "tool");
		assert.equal(first.receipt?.state, "partial");
		assert.equal(first.patch?.conflicts[0]?.path, other);
		assert.equal(first.patch.evidence?.[0]?.lines.at(-1)?.text, "+中间版本");
		assert.equal(second.patch?.evidence?.[0]?.lines.at(-1)?.text, "+初始版本");
		const review: ISessionReview = sessionReview(recoverSession(reader.events), new Set([turnId]), undefined);
		assert.deepEqual(review.restored?.netChanges, []);
		assert.deepEqual(review.restored.limitations, []);
		assert.equal(review.restored.changes.length, 3);
		assert.equal(await readFile(path, "utf8"), "用户后续编辑\n");
	} finally {
		await writer?.close();
		await reader?.close();
		await rm(root, { recursive: true, force: true, maxRetries: 3 });
	}
}

/** 外部编辑、无收据操作和命令只能标注范围，不能据此报告本轮没有变化 */
function excludeInconsistentEvidence(): void {
	const events: ISessionEvent[] = [];
	const turnId: string = "mixed";
	/**
	 * 为缺少结算的中断现场保留已确认前缀
	 * @param data 记录的单条事实
	 */
	function append(data: TSessionEventData): void {
		events.push({ version: SESSION_FORMAT_VERSION, sessionId: "mixed", seq: events.length + 1,
			at: new Date(events.length).toISOString(), data });
	}

	append({ type: "session.created", workspace: { executionRoot: process.cwd() } });
	append(modelStart(turnId, "分批编辑"));
	for (const [index, operationId] of ["first", "external", "missing", "shell"].entries()) {
		const source: ICallReference = { ...call, index, toolCallId: operationId };
		const patch: TExecutionIntent = { tool: "applyPatch", scope: "workspace", paths: ["target"] };
		const action: TExecutionIntent = operationId === "shell" ? target : patch;
		append({ type: "tool.started", turnId, call: source, tool: action.tool, input: "", target: "target" });
		append({ type: "operation.started", turnId, operationId, call: source, target: action });
		if (index < 2) {
			const before: Buffer = Buffer.from(index === 0 ? "A" : "external");
			const after: Buffer = Buffer.from(index === 0 ? "B" : "A");
			append({ type: "operation.finished", turnId, operationId, result: {
				status: "applied", applied: ["target"], conflicts: [],
				evidence: [createPatchEvidence("target", "target", before, after)],
			} });
		}
	}

	const review: ISessionReview = sessionReview(recoverSession(events), new Set([turnId]), undefined);
	assert.deepEqual(review.current?.netChanges, []);
	assert.deepEqual(review.current.limitations, ["补丁间版本不连续", "补丁缺少最终收据", "未覆盖命令或作业可能产生的修改"]);
	assert.partialDeepStrictEqual(review.current.uncertain, [{ operationId: "missing" }, { operationId: "shell" }]);
}

/** 补丁通过预检之后仍可能在写入前被取消，或在实际提交期间失去收据 */
function showPatchFailures(): void {
	for (const reason of ["cancelled", "denied", "unconfirmed"] as const) {
		const timeline: ConversationTimeline = new ConversationTimeline();
		const turnId: string = "edit";
		const operationId: string = "write";
		timeline.record(modelStart(turnId, "修改"));
		timeline.record({ type: "tool.started", turnId, tool: "applyPatch", call, input: "原请求", target: "x" });
		timeline.record({ type: "operation.started", turnId, operationId, call,
			target: { tool: "applyPatch", scope: "workspace", paths: ["x"] } });
		timeline.record({ type: "operation.finished", turnId, operationId, result: {
			status: "conflict", applied: [], uncertain: reason === "unconfirmed" ? ["x"] : [],
			conflicts: [{ path: "x", reason, phase: "commit", message: "未确认写入" }],
		} });
		assert.partialDeepStrictEqual(timeline.items[1], {
			role: "tool", operationId, receipt: { state: reason === "unconfirmed" ? "uncertain" : reason },
		});
	}
}

void test("ConversationTimeline 分别标记 applyPatch 提交时取消、拒绝和结果未知", showPatchFailures);
void test("SessionStore 重开后仍可查看部分成功的 applyPatch 与还原证据，轮次净变化为空", restorePatchEvidence);
void test("sessionReview 发现摘要断裂、缺少收据或 Shell 时标明覆盖范围", excludeInconsistentEvidence);
void test("ConversationTimeline 仅用 tool.started 中的匹配调用关联执行意图", requireCallPosition);
void test("sessionReview 区分原命令与人工重跑，重开后时间线保留原退出码", reviewManualVerification);
