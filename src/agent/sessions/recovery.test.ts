import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import type { ICallReference, ICallSummary } from "../modelRequests.js";
import { modelFinish, modelStart } from "./eventFixtures.js";
import { type ISessionRecovery, recoverSession, recoveryContext } from "./recovery.js";
import { type ISessionReview, sessionReview } from "./review.js";
import { type ISessionJournal, type ISessionWorkspace, SessionStore } from "./store.js";
import { ConversationTimeline } from "./timeline.js";

/** 并行工具逆序结束时，按意图顺序恢复各自结果和待核实事项 */
async function recoverParallelOperations(): Promise<void> {
	const temp: string = await realpath(await mkdtemp(join(tmpdir(), "nca-recover-parallel-")));
	const store: SessionStore = new SessionStore(join(temp, "state"));
	const workspace: ISessionWorkspace = { executionRoot: temp };
	let writer: ISessionJournal | undefined;
	let resumed: ISessionJournal | undefined;
	try {
		writer = await store.create(workspace);
		const turnId: string = "parallel";
		writer.append(modelStart(turnId, "同时修改三个文件"));
		const calls: ICallSummary[] = [];
		for (const operationId of ["first", "second", "third"]) {
			const call: ICallReference = {
				stepId: 1, attemptId: 1, index: calls.length, toolCallId: "patch-" + operationId,
			};
			calls.push({ toolName: "applyPatch", toolCallId: call.toolCallId });
			const path: string = operationId + ".txt";
			writer.append({ type: "tool.started", turnId, tool: "applyPatch", call, input: "替换内容", target: path });
			writer.append({ type: "operation.started", turnId, operationId, call,
				target: { tool: "applyPatch", scope: "workspace", paths: [path] } });
		}

		writer.append({
			type: "operation.finished", turnId, operationId: "second",
			result: { status: "applied", applied: ["second.txt"], conflicts: [] },
		});
		writer.append(modelFinish(turnId, "用户取消", "cancelled", calls));
		writer.append({
			type: "operation.finished", turnId, operationId: "first", result: {
				status: "conflict", applied: ["first.txt"], conflicts: [{ path: "conflict.txt", message: "文件已变化" }],
			},
		});
		await writer.close();

		resumed = await store.open(workspace, writer.id);
		const recovery: ISessionRecovery = recoverSession(resumed.events);
		assert.deepEqual([...recovery.turns[0]?.effects.keys() ?? []], ["first", "second", "third"]);
		const timeline: ConversationTimeline = new ConversationTimeline(resumed.events);
		assert.equal(timeline.items.length, 5);
		const late: typeof timeline.items[number] | undefined = timeline.items[1];
		assert.ok(late?.role === "tool");
		assert.equal(late.call.toolCallId, "patch-first");
		assert.equal(late.receipt?.state, "partial");
		assert.equal(late.uncertain, undefined);
		assert.partialDeepStrictEqual(timeline.items[3], { role: "tool", operationId: "third", uncertain: true });
		const context: string = recoveryContext(recovery) ?? "";
		assert.match(context, /first\.txt.*已记录结果.*conflict/u);
		assert.match(context, /second\.txt.*已记录结果.*applied/u);
		assert.match(context, /third\.txt.*待核实，缺少最终结果/u);
		const review: ISessionReview = sessionReview(recovery, new Set([turnId]), undefined);
		assert.deepEqual(review.restored?.changes, [
			{ path: "first.txt", state: "applied" }, { path: "conflict.txt", state: "conflict", message: "文件已变化" },
			{ path: "second.txt", state: "applied" },
		]);
		assert.partialDeepStrictEqual(review.restored.uncertain, [{ operationId: "third" }]);
	} finally {
		await writer?.close();
		await resumed?.close();
		await rm(temp, { recursive: true, force: true });
	}
}

void test("recoverSession 将并行 applyPatch 的晚到结果归入原操作并保留待核实事项", recoverParallelOperations);
