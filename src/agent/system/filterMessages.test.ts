import assert from "node:assert/strict";
import { test } from "node:test";

import type { ModelMessage } from "ai";

import { filterCompatibleMessages, portableModelMessage } from "./filterMessages.js";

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

/** 保留跨网关可重放的对话和工具配对，原始档案保留源网关信息 */
function checkPortableMessages(): void {
	const providerOptions = { openai: { promptCacheBreakpoint: "old-gateway-cache" } } satisfies
		NonNullable<ModelMessage["providerOptions"]>;
	const original: ModelMessage[] = [
		{
			role: "assistant", providerOptions, content: [
				{ type: "text", text: "调用工具", providerOptions },
				{ type: "reasoning", text: "旧网关推理", providerOptions },
				{ type: "tool-call", toolCallId: "call-2", toolName: "readFile", input: { path: "sample" },
					providerOptions },
			],
		},
		{
			role: "tool", content: [{ type: "tool-result", toolCallId: "call-2", toolName: "readFile",
				output: { type: "text", value: "原文" }, providerOptions }],
		},
	];
	const portable: ModelMessage[] = original.map(portableModelMessage);
	assert.deepEqual(portable, [
		{
			role: "assistant", content: [
				{ type: "text", text: "调用工具" },
				{ type: "tool-call", toolCallId: "call-2", toolName: "readFile", input: { path: "sample" } },
			],
		},
		{
			role: "tool", content: [{ type: "tool-result", toolCallId: "call-2", toolName: "readFile",
				output: { type: "text", value: "原文" } }],
		},
	]);
	assert.match(JSON.stringify(original), /old-gateway-cache/u);
}

void test("filterCompatibleMessages 移除没有可回放内容的 assistant 消息", checkIncompatibleMessages);
void test("filterCompatibleMessages 保留没有正文的 tool-call 及其 tool 结果", checkToolMessages);
void test("portableModelMessage 跨网关保留正文与 tool-call 配对并移除网关私有信息", checkPortableMessages);
