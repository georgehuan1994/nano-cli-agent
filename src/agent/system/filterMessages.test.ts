import assert from "node:assert/strict";
import { test } from "node:test";

import type { ModelMessage } from "ai";

import { filterCompatibleMessages } from "./filterMessages.js";

/** 检查字符串和分段形式的历史消息 */
function checkIncompatibleMessages(): void {
	const compatible: ModelMessage[] = [
		{ role: "system", content: "system prompt" },
		{ role: "user", content: "question" },
		{ role: "assistant", content: "answer" },
		{ role: "assistant", content: [{ type: "text", text: "follow-up" }] },
	];
	const messages: ModelMessage[] = [
		{ role: "assistant", content: " \t" },
		...compatible,
		{ role: "assistant", content: [] },
		{
			role: "assistant",
			content: [
				{ type: "reasoning", text: "thinking" },
				{ type: "text", text: " " },
			],
		},
	];

	assert.deepEqual(filterCompatibleMessages(messages), compatible);
}

/** 检查工具调用链在过滤后仍然完整 */
function checkToolMessages(): void {
	const messages: ModelMessage[] = [
		{
			role: "assistant",
			content: [{ type: "tool-call", toolCallId: "call-1", toolName: "getCurrentDateTime", input: {} }],
		},
		{
			role: "tool",
			content: [
				{
					type: "tool-result",
					toolCallId: "call-1",
					toolName: "getCurrentDateTime",
					output: { type: "text", value: "12:00" },
				},
			],
		},
	];

	assert.deepEqual(filterCompatibleMessages(messages), messages);
}

void test("filterCompatibleMessages 移除没有可回放内容的 assistant 消息", checkIncompatibleMessages);
void test("filterCompatibleMessages 保留没有正文的 tool-call 及其 tool 结果", checkToolMessages);
