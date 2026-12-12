import assert from "node:assert/strict";
import { test } from "node:test";

import type { ModelMessage, ToolCallPart, ToolResultPart } from "ai";
import { MockLanguageModelV2 } from "ai/test";
import { countTokens } from "gpt-tokenizer";

import type { IOpenAIConfig } from "../../types.js";
import { INTERACTIVE_SYSTEM_PROMPT } from "../system/prompt.js";
import { readHistoryItem } from "../tools/history.js";
import { ContextWindow } from "./contextWindow.js";
import { type HistoryTurn, SessionHistory } from "./sessionHistory.js";

const config: IOpenAIConfig = {
	modelName: "gateway-alias",
	baseURL: "https://example.invalid/v1",
	apiKey: "mock-window",
	reasoningEffort: "low",
	contextWindow: 1_500,
};

/**
 * 为一次已完成的模拟工具执行生成匹配的 SDK 消息
 * @param id 工具调用和结果共用的标识
 * @param text 工具返回给模型的原文
 */
function toolStep(id: string, text: string): ModelMessage[] {
	return [
		{ role: "assistant", content: [{
			type: "tool-call", toolCallId: id, toolName: "execCommand", input: { command: "pnpm test", description: "测试" },
		}] },
		{ role: "tool", content: [{
			type: "tool-result", toolCallId: id, toolName: "execCommand", output: { type: "text", value: text },
		}] },
	];
}

/** 返回遵守小窗口预算的固定摘要 */
function summaryModel(): MockLanguageModelV2 {
	return new MockLanguageModelV2({
		doGenerate: {
			content: [{ type: "text", text: "保留用户的版本约束" }],
			finishReason: "stop", usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 }, warnings: [],
		},
	});
}

/**
 * 通过实际轮次提交完成一组问答，供窗口裁剪测试使用
 * @param session 保留之前轮次的会话
 * @param question 当前问题
 * @param answer 已生成的完整答复
 */
function commitAnswer(session: SessionHistory, question: string, answer: string): void {
	const turn: HistoryTurn = session.begin(question);
	turn.stage([{ role: "assistant", content: answer }]);
	turn.commit(turn.checkpoint);
}

/** 验证超过预算的用户请求在本地被拦截 */
async function oversizedQuestion(): Promise<void> {
	const model: MockLanguageModelV2 = summaryModel();
	const turn: HistoryTurn = new SessionHistory().begin(" 超长输入".repeat(2_000));
	const window: ContextWindow = new ContextWindow(config, {}, model, turn);
	await assert.rejects(window.prepare(), /当前用户输入.*超过输入预算/u);
	assert.equal(model.doGenerateCalls.length, 0);
	assert.deepEqual(window.checkpoint, turn.checkpoint);
}

void test("ContextWindow 在用户输入本身过长时本地报错并保留 checkpoint", oversizedQuestion);

/** 验证旧工具交互可分批总结，当轮问题、最新用到的调用与结果继续按序传递 */
async function longToolTurn(): Promise<void> {
	const model: MockLanguageModelV2 = summaryModel();
	const session: SessionHistory = new SessionHistory();
	const question: string = "请检查历史日志里的 <|endoftext|> 和错误";
	const turn: HistoryTurn = session.begin(question);
	const window: ContextWindow = new ContextWindow(config, {}, model, turn);
	assert.deepEqual(await window.prepare(), [{ role: "user", content: question }]);
	// 保持在作业单项 8 KiB 上限内，确保窗口裁剪仍需分批总结原文
	turn.stage(toolStep("call-older", "日志 🧪".repeat(680)));
	const preview: ModelMessage[] = await window.prepare();
	const itemId: string | undefined = turn.entries[2]?.items[0]?.id;
	assert.ok(itemId !== undefined);
	assert.equal(preview.length, 3);
	assert.ok(JSON.stringify(preview[2]).includes(itemId));
	assert.match(JSON.stringify(preview[2]), /call-older/u);
	assert.deepEqual([...model.doGenerateCalls], []);
	assert.ok(window.pageLimit > 0 && window.pageLimit < 4_000);

	// 前一组工具调用已结束且可压缩，新一组仍须完整呈现给主请求
	const latest: ModelMessage[] = toolStep("call-recent", "expected 2, actual 3");
	turn.stage(latest);
	const messages: ModelMessage[] = await window.prepare();
	assert.deepEqual(messages.slice(1), [{ role: "user", content: question }, ...latest]);
	assert.match(JSON.stringify(messages[0]), /版本约束/u);
	assert.equal(window.checkpoint.through, 3);
	assert.ok(model.doGenerateCalls.length > 1);
	let summaryPrompts: string = "";
	for (const call of model.doGenerateCalls) {
		assert.ok(call.tools === undefined || call.tools.length === 0);
		const prompt: string = JSON.stringify(call.prompt);
		assert.ok(countTokens(prompt, { disallowedSpecial: new Set() }) < 1_500);
		summaryPrompts += prompt;
	}

	assert.ok(summaryPrompts.includes(question) && summaryPrompts.includes(itemId));
	const callsBefore: number = model.doGenerateCalls.length;
	assert.deepEqual(await window.prepare(), messages);
	assert.equal(model.doGenerateCalls.length, callsBefore);
	turn.stage([{ role: "assistant", content: "已查明错误" }]);
	turn.commit(window.checkpoint);
	const next: HistoryTurn = session.begin("继续");
	const nextWindow: ContextWindow = new ContextWindow(config, {}, model, next);
	const nextMessages: ModelMessage[] = await nextWindow.prepare();
	assert.deepEqual(nextMessages.slice(1, 3), latest);
	assert.equal(model.doGenerateCalls.length, callsBefore);
}

void test("ContextWindow 在同一轮溢出时预览工具结果并按完整 tool 交互压缩", longToolTurn);

/** 验证超过触发线后选用满足 25% 目标的最早切点 */
async function compactToQuarter(): Promise<void> {
	const model: MockLanguageModelV2 = summaryModel();
	const session: SessionHistory = new SessionHistory();
	const first: string = " first".repeat(4_000);
	const second: string = " second".repeat(1_800);
	commitAnswer(session, "检查第一项", first);
	commitAnswer(session, "检查第二项", second);
	const third: HistoryTurn = session.begin("检查第三项");
	const history: ModelMessage[] = [
		{ role: "user", content: "检查第一项" },
		{ role: "assistant", content: first },
		{ role: "user", content: "检查第二项" },
		{ role: "assistant", content: second },
		{ role: "user", content: "检查第三项" },
	];
	const wide: IOpenAIConfig = { ...config, contextWindow: 10_000 };
	const initial: ContextWindow = new ContextWindow(wide, {}, model, third);
	assert.deepEqual(await initial.prepare(), history);
	assert.equal(model.doGenerateCalls.length, 0);

	third.stage([{ role: "assistant", content: " third".repeat(2_000) }]);
	third.commit(initial.checkpoint);
	const fourth: string = " fourth".repeat(600);
	commitAnswer(session, "检查第四项", fourth);
	const window: ContextWindow = new ContextWindow(wide, {}, model, session.begin("继续检查"));
	assert.deepEqual(await window.prepare(), [
		{ role: "assistant", content: "[历史会话摘要]\n保留用户的版本约束" },
		{ role: "user", content: "检查第四项" },
		{ role: "assistant", content: fourth },
		{ role: "user", content: "继续检查" },
	]);
	assert.equal(window.checkpoint.through, 6);
}

void test("ContextWindow 超过 80% 后按 25% 的 token 目标保留近期轮次", compactToQuarter);

/** 验证合并失败时仍可从先前的检查点重试 */
async function emptySummary(): Promise<void> {
	const model: MockLanguageModelV2 = new MockLanguageModelV2({
		doGenerate: {
			content: [{ type: "text", text: " " }],
			finishReason: "stop", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, warnings: [],
		},
	});
	const session: SessionHistory = new SessionHistory();
	commitAnswer(session, "保留路径", " 字段".repeat(2_000));
	const turn: HistoryTurn = session.begin("再查一次");
	const window: ContextWindow = new ContextWindow(config, {}, model, turn);
	await assert.rejects(window.prepare(), /摘要为空或超出预算/u);
	assert.deepEqual(window.checkpoint, turn.checkpoint);
	assert.equal(turn.entries.length, 3);
}

void test("ContextWindow 收到空 summary 时保留原始档案和覆盖边界", emptySummary);

/** 非空的半份摘要不能覆盖已确认的历史边界 */
async function rejectTruncatedSummary(): Promise<void> {
	const model: MockLanguageModelV2 = new MockLanguageModelV2({
		doGenerate: {
			content: [{ type: "text", text: "用户的需求是" }],
			finishReason: "length", usage: { inputTokens: 7, outputTokens: 5, totalTokens: 12 }, warnings: [],
		},
	});
	const session: SessionHistory = new SessionHistory();
	commitAnswer(session, "请保留现有改动", " 文件".repeat(2_000));
	const turn: HistoryTurn = session.begin("继续");
	const window: ContextWindow = new ContextWindow(config, {}, model, turn);
	await assert.rejects(window.prepare(), /摘要未完整生成/u);
	assert.equal(model.doGenerateCalls.length, 1);
	assert.deepEqual(window.checkpoint, turn.checkpoint);
	assert.equal(turn.entries.length, 3);
}

void test("ContextWindow 在 length 时丢弃非空的残缺摘要", rejectTruncatedSummary);

/** 验证大型命令输出在无窗口配置时依旧通过原始 ID 取回 */
async function boundHugeToolOutput(): Promise<void> {
	const model: MockLanguageModelV2 = summaryModel();
	const turn: HistoryTurn = new SessionHistory().begin("执行命令");
	const text: string = "日志 ".repeat(170_000);
	turn.stage(toolStep("huge-log", text));
	const unconfigured: IOpenAIConfig = { ...config, contextWindow: undefined };
	const window: ContextWindow = new ContextWindow(unconfigured, {}, model, turn);
	const visible: ModelMessage[] = await window.prepare();
	const result: string = JSON.stringify(visible[2]);
	const itemId: string | undefined = turn.entries[2]?.items[0]?.id;
	assert.ok(itemId !== undefined && result.includes(itemId));
	assert.ok(result.length < 3_000);
	assert.ok((turn.entries[2]?.items[0]?.text.length ?? 0) > 100_000);
	assert.equal(window.pageLimit, 16_000);
}

void test("ContextWindow 未配置窗口时为 MiB 级输出保留限长预览和原始 ID", boundHugeToolOutput);

/** 验证系统提示仅用于本次主请求，大型归档的摘要只提交有 ID 的摘录 */
async function pinSystemInstructions(): Promise<void> {
	const model: MockLanguageModelV2 = summaryModel();
	const session: SessionHistory = new SessionHistory();
	const old: HistoryTurn = session.begin("扫描日志");
	old.stage(toolStep("large", "失败 🧪".repeat(80_000)));
	old.stage([{ role: "assistant", content: "执行结束" }]);
	old.commit(old.checkpoint);
	const next: HistoryTurn = session.begin("继续检查");
	const window: ContextWindow = new ContextWindow(config, {}, model, next);
	const projected: ModelMessage[] = await window.prepare(INTERACTIVE_SYSTEM_PROMPT + "\n始终按 UTC 输出");
	assert.deepEqual(projected[1], { role: "user", content: "继续检查" });
	assert.doesNotMatch(JSON.stringify(projected), /始终按 UTC 输出/u);
	assert.ok(window.checkpoint.through > 0);
	assert.equal(model.doGenerateCalls.length, 1);
	assert.ok(JSON.stringify(model.doGenerateCalls[0]?.prompt).length < 2_000);
	assert.ok(!JSON.stringify(model.doGenerateCalls[0]?.prompt).includes("始终按 UTC 输出"));
	next.stage([{ role: "assistant", content: " 日志".repeat(2_000) }]);
	next.commit(window.checkpoint);
	const last: HistoryTurn = session.begin("再查");
	const lastWindow: ContextWindow = new ContextWindow(config, {}, model, last);
	const final: ModelMessage[] = await lastWindow.prepare(INTERACTIVE_SYSTEM_PROMPT + "\n按本地时间输出");
	assert.deepEqual(final[1], { role: "user", content: "再查" });
	assert.doesNotMatch(JSON.stringify(final), /始终按 UTC 输出|按本地时间输出/u);
	assert.ok(lastWindow.checkpoint.through > window.checkpoint.through);
}

void test("ContextWindow 两次压缩均不归档 system 提示并限制长日志摘要成本", pinSystemInstructions);

/** 验证为单步预算缩短历史分页时仍指向原始条目及正确的下一码点 */
async function keepReadSource(): Promise<void> {
	const model: MockLanguageModelV2 = summaryModel();
	const turn: HistoryTurn = new SessionHistory().begin("读取归档");
	const ref: string = "old-record";
	turn.stage([
		{ role: "assistant", content: [{
			type: "tool-call", toolCallId: "page", toolName: "readHistoryItem", input: { id: ref, offset: 7 },
		}] },
		{ role: "tool", content: [{
			type: "tool-result", toolCallId: "page", toolName: "readHistoryItem",
			output: { type: "json", value: { id: ref, offset: 7, text: "🟦".repeat(1_500), nextOffset: 1_507 } },
		}] },
	]);
	const window: ContextWindow = new ContextWindow(config, {}, model, turn);
	const result: ModelMessage | undefined = (await window.prepare()).at(-1);
	assert.ok(result?.role === "tool");
	assert.deepEqual(result.content[0]?.output, {
		type: "json", value: { id: ref, offset: 7, text: "🟦".repeat(96), nextOffset: 103 },
	});
}

void test("ContextWindow 缩短 readHistoryItem 返回时保留来源 ID 与 Unicode nextOffset", keepReadSource);

/** 让整批长日志越过模型预览上限，确认调用顺序、头尾、错误位置和压缩后的原文回查 */
async function largeBatch(): Promise<void> {
	const turn: HistoryTurn = new SessionHistory().begin("按计划 v3，只检查入口，还未验收退出码");
	const calls: ToolCallPart[] = [];
	const results: ToolResultPart[] = [];
	const prefix: string = "开头\n" + "🟢".repeat(17_000);
	for (let index: number = 0; index < 10; index++) {
		const toolCallId: string = "job-" + String(index);
		const toolName: string = "execCommand";
		calls.push({ type: "tool-call", toolName, toolCallId, input: { command: "test" } });
		const log: string = prefix + "ERROR " + toolCallId + "\n" + "✓".repeat(4_000) + "结尾";
		results.push({ type: "tool-result", toolName, toolCallId, output: { type: "text", value: log } });
	}

	turn.stage([{ role: "assistant", content: calls }, { role: "tool", content: results }]);
	const model: MockLanguageModelV2 = summaryModel();
	const wide: ContextWindow = new ContextWindow({ ...config, contextWindow: undefined }, {}, model, turn);
	const batch: ModelMessage | undefined = (await wide.prepare()).at(-1);
	assert.ok(batch?.role === "tool");
	assert.ok(Buffer.byteLength(JSON.stringify(batch.content)) < 32 * 1024);
	const offset: number = Array.from(prefix).length;
	for (const [index, part] of batch.content.entries()) {
		assert.equal(part.toolCallId, "job-" + String(index));
		const preview: string = JSON.stringify(part.output);
		assert.match(preview, /开头.*ERROR job-\d.*结尾.*readHistoryItem/u);
		assert.ok(preview.includes(`offset=${String(offset)}`));
	}

	turn.stage(toolStep("next", "未验收入口行为"));
	const narrow: ContextWindow = new ContextWindow(config, {}, model, turn);
	const messages: string = JSON.stringify(await narrow.prepare());
	assert.match(messages, /计划 v3，只检查入口，还未验收退出码/u);
	assert.match(messages, /未验收入口行为/u);
	const id: string | undefined = turn.entries[2]?.items[0]?.id;
	assert.ok(id !== undefined && messages.includes(`id=${id} offset=${String(offset)}`));
	assert.equal(readHistoryItem(turn, { id, offset, limit: 11 }).text, "ERROR job-0");
	assert.match(JSON.stringify(model.doGenerateCalls[0]?.prompt), /outstanding acceptance criteria/u);
}

void test("ContextWindow 限制批次字节并保留关键 error、首尾和压缩后回查位置", largeBatch);

/** 验证新追加的作业报告重新计入同一上下文的固定输入成本 */
async function newPromptBudget(): Promise<void> {
	const turn: HistoryTurn = new SessionHistory().begin("继续");
	const model: MockLanguageModelV2 = summaryModel();
	const window: ContextWindow = new ContextWindow(config, {}, model, turn);
	const initial: ModelMessage[] = await window.prepare();
	await assert.rejects(window.prepare(" 新作业".repeat(1_500)), /系统提示.*超过输入预算/u);
	assert.equal(model.doGenerateCalls.length, 0);
	assert.deepEqual(await window.prepare(), initial);
}

void test("ContextWindow 每步重算新 system 提示且超限时不发送摘要", newPromptBudget);
