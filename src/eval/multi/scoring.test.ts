import assert from "node:assert/strict";
import { test } from "node:test";

import { MockLanguageModelV2 } from "ai/test";

import type { TMultiturnTarget } from "./cases.js";
import type { IMultiturnResult } from "./executor.js";
import { outputQuality, toolOrder, toolsAvoided } from "./scoring.js";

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

/** 验证任意一步调用禁用工具都会扣分 */
function testForbiddenTools(): void {
	const output: IMultiturnResult = resultWithOrder(["listFiles", "shell", "readFile"]);
	assert.equal(toolsAvoided(output, target), 0);
	assert.equal(toolsAvoided(resultWithOrder(["listFiles", "readFile"]), target), 1);
	assert.equal(toolsAvoided(output, { ...target, forbiddenTools: [] }), 1);
}

void test("toolsAvoided 检查全部步骤中的禁用工具并支持空列表", testForbiddenTools);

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

/** 验证 judge 看到的任务、工具结果和实际回复，以及分数的换算 */
async function testJudgeScore(): Promise<void> {
	const model: MockLanguageModelV2 = createJudgeModel(8);
	const output: IMultiturnResult = resultWithOrder(["listFiles", "readFile"]);
	assert.equal(await outputQuality(model, output, target), 0.8);
	const [request]: MockLanguageModelV2["doGenerateCalls"] = model.doGenerateCalls;
	assert.equal(request?.responseFormat?.type, "json");
	const message: (typeof request.prompt)[number] | undefined = request.prompt.at(-1);
	assert.equal(message?.role, "user");
	const part: (typeof message.content)[number] | undefined = message.content[0];
	assert.equal(part?.type, "text");
	const payload: unknown = JSON.parse(part.text);
	assert.deepEqual(payload, {
		originalTask: target.originalTask,
		mockToolResults: target.mockToolResults,
		toolCallOrder: output.toolCallOrder,
		finalResponse: output.text,
	});
}

void test("outputQuality 依据原始任务、mock 结果和最终回复进行 LLM judge 评分", testJudgeScore);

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
	assert.equal(model.doGenerateCalls.length, 0);
	await assert.rejects(outputQuality(model, output, target), /无效评分/);
}

void test("缺少 target 或 LLM judge 分数越界时报告错误", testScoringErrors);
