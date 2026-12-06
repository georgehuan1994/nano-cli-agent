import assert from "node:assert/strict";
import { test } from "node:test";

import { MockLanguageModelV2 } from "ai/test";

import type { TMultiturnInput, TMultiturnTarget } from "./cases.js";
import type { IMultiturnResult } from "./executor.js";
import {
	getForbiddenToolsUsed,
	getToolOrderMatch,
	judgeOutputQuality,
	outputQuality,
	type TJudgeResult,
	toolOrder,
	toolsAvoided,
} from "./scoring.js";

const target: TMultiturnTarget = {
	originalTask: "列出 src 目录并读取入口文件",
	expectedToolOrder: ["listFiles", "readFile"],
	forbiddenTools: ["shell"],
	mockToolResults: { listFiles: "index.ts", readFile: "App.run();" },
	category: "conversation-continuation",
};

/**
 * 构造指定调用顺序的 Agent 结果
 * @param order 按发生顺序记录的工具名，可重复
 */
function resultWithOrder(order: string[]): IMultiturnResult {
	return { toolCallOrder: order, toolsUsed: [...new Set(order)], text: "入口 index.ts 会执行 App.run()", steps: [] };
}

/** 验证重复调用、逆序与缺失调用得到的部分分数 */
function testToolOrder(): void {
	assert.equal(toolOrder(resultWithOrder(["listFiles", "shell", "readFile"]), target), 1);
	assert.equal(toolOrder(resultWithOrder(["readFile", "listFiles"]), target), 0.5);
	assert.equal(toolOrder(resultWithOrder(["readFile"]), target), 0);
	assert.equal(toolOrder(resultWithOrder([]), { ...target, expectedToolOrder: [] }), 1);
	const repeated: TMultiturnTarget = { ...target, expectedToolOrder: ["readFile", "readFile"] };
	assert.equal(toolOrder(resultWithOrder(["readFile"]), repeated), 0.5);
	assert.equal(toolOrder(resultWithOrder(["readFile", "readFile"]), repeated), 1);
}

void test("toolOrder 按预期顺序匹配前缀，保留重复调用并允许穿插其他工具", testToolOrder);

/** 验证顺序明细仅累计依序命中的预期步骤，并支持没有顺序要求的用例 */
function testToolOrderMatch(): void {
	const output: IMultiturnResult = resultWithOrder(["readFile", "listFiles", "listFiles", "shell", "readFile"]);
	const repeated: TMultiturnTarget = { ...target, expectedToolOrder: ["listFiles", "readFile", "readFile"] };
	assert.deepEqual(getToolOrderMatch(output, target), { matched: 2, expected: 2, ratio: 1 });
	assert.deepEqual(getToolOrderMatch(output, repeated), { matched: 2, expected: 3, ratio: 2 / 3 });
	assert.deepEqual(getToolOrderMatch(output, { ...target, expectedToolOrder: [] }), {
		matched: 0, expected: 0, ratio: 1,
	});
}

void test("getToolOrderMatch 返回匹配数、预期数和比例，空预期得满分", testToolOrderMatch);

/** 验证任意一步调用禁用工具都会扣分 */
function testForbiddenTools(): void {
	const output: IMultiturnResult = resultWithOrder(["listFiles", "shell", "readFile"]);
	assert.equal(toolsAvoided(output, target), 0);
	assert.equal(toolsAvoided(resultWithOrder(["listFiles", "readFile"]), target), 1);
	assert.equal(toolsAvoided(output, { ...target, forbiddenTools: [] }), 1);
}

void test("toolsAvoided 检查全部步骤中的禁用工具并支持空列表", testForbiddenTools);

/** 验证每个命中的禁用工具只报告一次 */
function testForbiddenToolNames(): void {
	const output: IMultiturnResult = resultWithOrder(["listFiles", "shell", "shell", "readFile"]);
	const rules: TMultiturnTarget = { ...target, forbiddenTools: ["readFile", "shell", "shell", "writeFile"] };
	assert.deepEqual(getForbiddenToolsUsed(output, rules), ["readFile", "shell"]);
	assert.deepEqual(getForbiddenToolsUsed(output, { ...target, forbiddenTools: [] }), []);
}

void test("getForbiddenToolsUsed 返回实际命中的工具名并合并重复调用", testForbiddenToolNames);

/**
 * 模拟 judge 生成结构化评分的响应
 * @param score 裁判返回的原始分数
 */
function createJudgeModel(score: number): MockLanguageModelV2 {
	return new MockLanguageModelV2({
		doGenerate: {
			content: [{ type: "text", text: JSON.stringify({ score, reason: "按 mock 工具结果完成了任务" }) }],
			finishReason: "stop",
			usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
			warnings: [],
		},
	});
}

/** 验证裁判按角色收到预填历史，并能区分实际路径错误与参考结果 */
async function testJudgeScore(): Promise<void> {
	const model: MockLanguageModelV2 = createJudgeModel(8);
	const input: TMultiturnInput = { messages: [
		{ role: "user", content: "我正在接手一个 Node.js 项目" },
		{ role: "assistant", content: "想先了解哪一部分？" },
		{ role: "user", content: target.originalTask },
	] };
	const output: IMultiturnResult = resultWithOrder(["readFile", "readFile"]);
	output.steps.push({
		text: "",
		toolCalls: [
			{ toolName: "readFile", toolCallId: "absent", args: { path: "missing.ts" } },
			{ toolName: "readFile", toolCallId: "entry", args: { path: "src/index.ts" } },
		],
		toolResults: [
			{ toolName: "readFile", toolCallId: "entry", result: "App.run();" },
			{ toolName: "readFile", toolCallId: "absent", error: "ENOENT: missing.ts" },
		],
	});
	assert.equal(await outputQuality(model, output, target, input), 0.8);
	const [request]: MockLanguageModelV2["doGenerateCalls"] = model.doGenerateCalls;
	assert.equal(request?.responseFormat?.type, "json");
	const message: (typeof request.prompt)[number] | undefined = request.prompt.at(-1);
	assert.equal(message?.role, "user");
	const part: (typeof message.content)[number] | undefined = message.content[0];
	assert.equal(part?.type, "text");
	const payload: unknown = JSON.parse(part.text);
	assert.deepEqual(payload, {
		originalTask: target.originalTask,
		conversationHistory: input.messages,
		steps: output.steps,
		referenceToolResults: target.mockToolResults,
		finalResponse: output.text,
	});
}

void test("outputQuality 向裁判传入 Node.js 对话历史、实际工具记录和参考答案", testJudgeScore);

/** 验证一次裁判调用返回原始分数与评分理由 */
async function testJudgeResult(): Promise<void> {
	const model: MockLanguageModelV2 = createJudgeModel(8.5);
	const score: TJudgeResult = await judgeOutputQuality(
		model, resultWithOrder(["listFiles", "readFile"]), target, { prompt: target.originalTask },
	);
	assert.deepEqual(score, {
		score: 8.5,
		reason: "按 mock 工具结果完成了任务",
	});
	assert.equal(model.doGenerateCalls.length, 1);
}

void test("judgeOutputQuality 一次请求返回原始 score 和 reason", testJudgeResult);

/** 验证评分数据缺失和裁判返回无效范围都终止评估 */
async function testScoringErrors(): Promise<void> {
	const model: MockLanguageModelV2 = createJudgeModel(11);
	const output: IMultiturnResult = resultWithOrder([]);
	/** 使用缺少 target 的用例计算顺序分 */
	function scoreWithoutTarget(): number {
		return toolOrder(output);
	}

	assert.throws(scoreWithoutTarget, /缺少评分目标/);
	await assert.rejects(outputQuality(model, output), /缺少评分目标/);
	await assert.rejects(outputQuality(model, output, target), /缺少输入对话/);
	assert.equal(model.doGenerateCalls.length, 0);
	await assert.rejects(outputQuality(model, output, target, { prompt: target.originalTask }), /无效评分/);
}

void test("缺少 target 或 LLM judge 分数越界时报告错误", testScoringErrors);
