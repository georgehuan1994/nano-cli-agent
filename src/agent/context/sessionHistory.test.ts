import assert from "node:assert/strict";
import test from "node:test";

import type { ModelMessage } from "ai";

import { readHistoryItem, searchHistory } from "../tools/history.js";
import {
	captureToolText, type HistoryTurn, type IHistoryCheckpoint, type IHistoryCommit, SessionHistory,
} from "./sessionHistory.js";

/** 验证只有完成的事务能同时推进消息和摘要 */
function commitTurns(): void {
	const session: SessionHistory = new SessionHistory();
	const first: HistoryTurn = session.begin("第一条");
	const concurrent: HistoryTurn = session.begin("较慢的同轮请求");
	const checkpoint: IHistoryCheckpoint = { through: 1, summary: "用户提了第一条" };
	first.stage([{ role: "assistant", content: "第一答复" }]);
	first.commit(checkpoint);

	/** 尝试从过期快照覆盖已提交历史 */
	function commitStale(): void {
		concurrent.commit({ through: 0, summary: "" });
	}

	assert.throws(commitStale, /历史已更新/u);
	const second: HistoryTurn = session.begin("继续");
	assert.equal(second.currentTurn, 2);
	assert.deepEqual(second.checkpoint, checkpoint);
	assert.deepEqual(second.entries[0], first.entries[0]);
	assert.equal(second.entries.length, 3);
	assert.equal(second.entries[1]?.message.content, "第一答复");
	assert.notEqual(second.entries.at(-1)?.id, concurrent.entries.at(-1)?.id);

	/** 验证重复提交被拒绝 */
	function commitTwice(): void {
		first.commit(checkpoint);
	}

	assert.throws(commitTwice, /已经提交/u);
}

/** 验证原始 SDK 分段和并行工具关联在回放时保持完整 */
function archiveParallelTools(): void {
	const messages: ModelMessage[] = [
		{ role: "user", content: "查一下两个来源" },
		{
			role: "assistant", content: [
				{ type: "tool-call", toolName: "webSearch", toolCallId: "a", input: { query: "搜索词" } },
				{ type: "tool-call", toolName: "getCurrentDateTime", toolCallId: "b", input: {} },
				{ type: "tool-call", toolName: "execCommand", toolCallId: "c",
					input: { command: "exit 7", description: "检查非零退出" } },
			],
		},
		{
			role: "tool", content: [
				{ type: "tool-result", toolName: "webSearch", toolCallId: "a", output: { type: "json", value: ["结果"] } },
				{
					type: "tool-result", toolName: "getCurrentDateTime", toolCallId: "b",
					output: { type: "error-text", value: "时间工具错误" },
				},
				{
					type: "tool-result", toolName: "execCommand", toolCallId: "c",
					output: { type: "json", value: { sessionId: "job-1", status: "exited", exitCode: 7 } },
				},
			],
		},
		{ role: "assistant", content: "本轮结束" },
		{ role: "user", content: "再核对一次" },
	];
	const session: SessionHistory = new SessionHistory();
	const first: HistoryTurn = session.begin("查一下两个来源");
	first.stage(messages.slice(1, -1));
	first.commit(first.checkpoint);
	const turn: HistoryTurn = session.begin("再核对一次");
	assert.equal(turn.currentTurn, 2);
	assert.equal(turn.entries.length, messages.length);
	for (const [index, entry] of turn.entries.entries()) {
		assert.deepEqual(entry.message, messages[index]);
		assert.equal(entry.id, entry.items[0]?.id);
	}

	assert.equal(turn.entries[1]?.items[0]?.text, JSON.stringify({ query: "搜索词" }));
	assert.equal(turn.entries[2]?.items[1]?.toolCallId, "b");
	assert.equal(turn.entries[2].items[1].text, "时间工具错误");
	assert.notEqual(turn.entries[2].items[0]?.id, turn.entries[2].items[1].id);
	const executionId: string | undefined = turn.entries[2].items[2]?.id;
	assert.ok(executionId !== undefined);
	const hits: ReturnType<typeof searchHistory> = searchHistory(turn, { query: "job-1", role: "tool" });
	assert.equal(hits.items[0]?.id, executionId);
	const saved: ReturnType<typeof readHistoryItem> = readHistoryItem(turn, { id: executionId });
	assert.equal(saved.toolCallId, "c");
	assert.ok(saved.text.includes("\"exitCode\":7"));
}

/** 验证单轮边界在写入和恢复时一致，用户或系统消息不能作为模型回复进入会话 */
function rejectMixedTurns(): void {
	const source: SessionHistory = new SessionHistory();
	const turn: HistoryTurn = source.begin("原始问题");
	const target: SessionHistory = new SessionHistory();
	for (const role of ["user", "system"] as const) {
		const message: ModelMessage = { role, content: "越过轮次边界" };
		/** 在模型步骤的位置注入其他角色 */
		function stageInvalid(): void {
			turn.stage([{ role: "assistant", content: "不应残留的正文" }, message]);
		}

		assert.throws(stageInvalid, /只能追加助手消息和工具结果/u);
		assert.deepEqual(turn.entries, [turn.request]);
		const record: IHistoryCommit = {
			serial: 1, turn: 1, checkpoint: turn.checkpoint,
			entries: [turn.request, { ...turn.request, id: "h1-2", message }],
		};
		/** 在持久记录中插入多余的输入 */
		function restoreInvalid(): void {
			target.restore(record);
		}

		assert.throws(restoreInvalid, /历史与提交轮次不符/u);
		assert.equal(target.committed.entries.length, 0);
	}

	turn.stage([{ role: "assistant", content: "答复" }]);
	turn.commit(turn.checkpoint, target.restore.bind(target));
	assert.deepEqual(target.committed, source.committed);
	assert.equal(target.begin("下一条").currentTurn, 2);
}

/** 验证档案的 UTF-8 字节上限正好位于多字节字符中间时保留完整码点 */
function boundCapture(): void {
	const budget: number = 1024 * 1024;
	const full: string = "x".repeat(budget - 4) + "🚀";
	assert.deepEqual(captureToolText(full), { text: full, truncated: false });
	const prefix: string = "x".repeat(budget - 1);
	const original: string = prefix + "🚀原始末尾";
	const turn: HistoryTurn = new SessionHistory().begin("给我日志");
	turn.stage([{
		role: "tool",
		content: [{
			type: "tool-result", toolCallId: "run", toolName: "execCommand", output: { type: "text", value: original },
		}],
	}]);
	const captured: ModelMessage | undefined = turn.entries[1]?.message;
	assert.equal(turn.entries[1]?.items[0]?.text, prefix);
	assert.equal(turn.entries[1].items[0].truncated, true);
	assert.ok(captured?.role === "tool");
	const value: unknown = captured.content[0]?.output.value;
	assert.ok(typeof value === "string");
	assert.ok(value.includes("采集已截断"));
	assert.ok(!value.includes("原始末尾"));
}

void test("HistoryTurn 成功后同时提交 SDK 消息和摘要，回滚过期轮次", commitTurns);
void test("SessionHistory 保持 SDK tool-call 和并行结果顺序", archiveParallelTools);
void test("SessionHistory 拒绝一轮内重复 user 或注入 system，失败后仍可提交有效历史", rejectMixedTurns);
void test("captureToolText 在 1 MiB 边界保留完整 Unicode 码点", boundCapture);
