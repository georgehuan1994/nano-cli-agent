import assert from "node:assert/strict";
import test from "node:test";

import { type HistoryTurn, SessionHistory } from "../context/sessionHistory.js";
import { readHistoryItem, searchHistory } from "./history.js";

/** 验证大日志的搜索位置、Unicode 翻页和预算 */
function locateLog(): void {
	const turn: HistoryTurn = new SessionHistory().begin("找到上次日志里的断言");
	const before: string = "前🚀".repeat(3200);
	turn.stage([{
		role: "tool", content: [{
			type: "tool-result", toolName: "execCommand", toolCallId: "log-1",
			output: { type: "text", value: before + "expected=🦊 actual=🐯\n" + "行".repeat(8000) },
		}],
	}]);
	const result: ReturnType<typeof searchHistory> = searchHistory(turn, {
		query: "expected", role: "tool", toolName: "execCommand",
	});
	const item: (typeof result.items)[number] | undefined = result.items[0];
	assert.ok(item);
	assert.equal(item.offset, 6400);
	assert.ok(item.preview.startsWith("expected=🦊"));
	assert.equal(item.toolCallId, "log-1");
	const first: ReturnType<typeof readHistoryItem> = readHistoryItem(turn, { id: item.id, offset: item.offset }, 10);
	assert.equal(first.text, "expected=🦊");
	assert.equal(first.nextOffset, 6410);
	const second: ReturnType<typeof readHistoryItem> = readHistoryItem(turn, { id: item.id, offset: first.nextOffset });
	assert.ok(second.text.startsWith(" actual=🐯\n"));
	assert.equal(Array.from(second.text).length, 4000);
	assert.equal(second.truncated, false);
	const beyond: ReturnType<typeof readHistoryItem> = readHistoryItem(turn, { id: item.id, offset: 99999 });
	assert.equal(beyond.text, "");
	assert.equal(beyond.nextOffset, undefined);
}

/** 验证逆序游标在新条目加入后仍稳定，并排除回查工具自己的参数和结果 */
function pageArchive(): void {
	const session: SessionHistory = new SessionHistory();
	const first: HistoryTurn = session.begin("早期需求");
	first.stage([{ role: "assistant", content: "收到早期需求" }]);
	first.commit({ through: 2, summary: "合成摘要" });
	const turn: HistoryTurn = session.begin("回忆早期需求");
	const page: ReturnType<typeof searchHistory> = searchHistory(turn, { query: "早期需求", limit: 1 });
	assert.equal(page.items[0]?.turn, 2);
	assert.ok(page.nextCursor !== undefined);
	turn.stage([
		{
			role: "assistant", content: [{
				type: "tool-call", toolName: "searchHistory", toolCallId: "q", input: { query: "早期需求" },
			}],
		},
		{
			role: "tool", content: [{
				type: "tool-result", toolName: "readHistoryItem", toolCallId: "r", output: { type: "text", value: "早期需求" },
			}],
		},
		{ role: "assistant", content: "后来补充的早期需求" },
	]);
	const older: ReturnType<typeof searchHistory> = searchHistory(turn, { query: "早期需求", cursor: page.nextCursor });
	assert.equal(older.items.length, 2);
	assert.equal(older.items[0]?.role, "assistant");
	assert.equal(older.items[1]?.role, "user");
	assert.equal(older.nextCursor, undefined);
	assert.equal(searchHistory(turn, { query: "合成摘要" }).items.length, 0);
	assert.equal(searchHistory(turn, { toolName: "readHistoryItem" }).items.length, 0);
	assert.equal(searchHistory(turn, { role: "user" }).items.length, 2);
	assert.equal(searchHistory(turn, {}).items.length, 4);

	/** 请求不存在的条目应得到可解释的工具错误 */
	function missingItem(): void {
		readHistoryItem(turn, { id: "bad" });
	}

	/** 未知游标不能默默重置到第一页 */
	function badCursor(): void {
		searchHistory(turn, { cursor: "bad" });
	}

	assert.throws(missingItem, /记录 ID/u);
	assert.throws(badCursor, /游标无效/u);
}

void test("searchHistory 定位长日志中的断言后 readHistoryItem 按 Unicode 码点连续翻页", locateLog);
void test("searchHistory 的稳定游标支持跨页并过滤摘要和回查副本", pageArchive);

/** 相同工具正文在搜索预览和分页里保留各自的成功或错误状态 */
function distinguishToolErrors(): void {
	const turn: HistoryTurn = new SessionHistory().begin("读取两个出口状态");
	turn.stage([{
		role: "tool", content: [
			{ type: "tool-result", toolName: "execCommand", toolCallId: "ok", output: { type: "text", value: "exit" } },
			{
				type: "tool-result", toolName: "execCommand", toolCallId: "fail",
				output: { type: "error-text", value: "exit" },
			},
		],
	}]);
	const { items }: ReturnType<typeof searchHistory> = searchHistory(turn, { role: "tool", query: "exit" });
	assert.equal(items.length, 2);
	for (const item of items) {
		const expected: string = item.toolCallId === "fail" ? "error" : "success";
		assert.equal(item.status, expected);
		const page: ReturnType<typeof readHistoryItem> = readHistoryItem(turn, { id: item.id });
		assert.equal(page.status, expected);
		assert.equal(page.text, "exit");
	}
}

void test("searchHistory 和 readHistoryItem 区分相同文本的 tool 成功结果与错误", distinguishToolErrors);
