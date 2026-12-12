import assert from "node:assert/strict";
import { test } from "node:test";

import { MockLanguageModelV2 } from "ai/test";

import type { TEvalToolName } from "../single/tools.js";
import type { TMultiturnInput, TMultiturnTarget } from "./cases.js";
import type { IMultiturnResult } from "./executor.js";
import {
	getForbiddenToolsUsed,
	getOperationOrderMatch,
	judgeOutputQuality,
	operationOrder,
	outputQuality,
	type TJudgeResult,
	toolCallEfficiency,
	toolsAvoided,
} from "./scoring.js";
import type { IWorkspaceOperation } from "./workspace.js";

const listSource: IWorkspaceOperation = { kind: "list", path: "src" };
const readEntry: IWorkspaceOperation = { kind: "read", path: "src/index.ts" };
const listRoot: IWorkspaceOperation = { kind: "list", path: "." };
const operationTools: Record<IWorkspaceOperation["kind"], TEvalToolName> = {
	list: "listFiles", read: "readFile", search: "searchFiles", patch: "applyPatch", test: "execCommand",
};

const target: TMultiturnTarget = {
	originalTask: "列出 src 目录并读取入口文件",
	expectedOperations: [listSource, readEntry],
	referenceResults: [
		{ operation: listSource, output: "index.ts" },
		{ operation: readEntry, output: "App.run();" },
	],
	category: "conversation-continuation",
};

/**
 * 构造完成指定操作的 Agent 结果
 * @param operations 模拟器实际成功执行的操作序列
 */
function resultWithOperations(operations: IWorkspaceOperation[]): IMultiturnResult {
	const toolCallOrder: string[] = [];
	for (const operation of operations) {
		toolCallOrder.push(operationTools[operation.kind]);
	}

	return {
		successfulOperations: operations,
		toolCallOrder,
		toolsUsed: [...new Set(toolCallOrder)],
		text: "入口 index.ts 会执行 App.run()",
		steps: [],
	};
}

/** 验证重复操作、逆序与访问错误路径时的部分分数 */
function testOperationOrder(): void {
	assert.equal(operationOrder(resultWithOperations([listSource, listRoot, readEntry]), target), 1);
	assert.equal(operationOrder(resultWithOperations([readEntry, listSource]), target), 0.5);
	assert.equal(operationOrder(resultWithOperations([readEntry]), target), 0);
	assert.equal(operationOrder(resultWithOperations([listRoot, { kind: "read", path: "src/App.tsx" }]), target), 0);
	assert.equal(operationOrder(resultWithOperations([]), { ...target, expectedOperations: [] }), 1);
	const repeated: TMultiturnTarget = { ...target, expectedOperations: [readEntry, readEntry] };
	assert.equal(operationOrder(resultWithOperations([readEntry]), repeated), 0.5);
	assert.equal(operationOrder(resultWithOperations([readEntry, readEntry]), repeated), 1);
}

void test("operationOrder 按操作与路径依序匹配，保留重复操作并允许穿插其他命令", testOperationOrder);

/** 验证顺序明细仅累计依序命中的预期步骤，并支持没有顺序要求的用例 */
function testOperationOrderMatch(): void {
	const output: IMultiturnResult = resultWithOperations([readEntry, listSource, listSource, listRoot, readEntry]);
	const repeated: TMultiturnTarget = { ...target, expectedOperations: [listSource, readEntry, readEntry] };
	assert.deepEqual(getOperationOrderMatch(output, target), { matched: 2, expected: 2, ratio: 1 });
	assert.deepEqual(getOperationOrderMatch(output, repeated), { matched: 2, expected: 3, ratio: 2 / 3 });
	assert.deepEqual(getOperationOrderMatch(output, { ...target, expectedOperations: [] }), {
		matched: 0, expected: 0, ratio: 1,
	});
}

void test("getOperationOrderMatch 返回匹配数、预期数和比例，空预期得满分", testOperationOrderMatch);

/** 验证工具调用效率按命中数与实际调用数计分，并独立处理零调用 */
function testToolCallEfficiency(): void {
	const partial: IMultiturnResult = resultWithOperations([listSource]);
	assert.equal(operationOrder(partial, target), 0.5);
	assert.equal(toolCallEfficiency(partial, target), 1);
	const repeated: IMultiturnResult = resultWithOperations([listSource, listSource, readEntry]);
	assert.equal(toolCallEfficiency(repeated, target), 2 / 3);
	assert.equal(toolCallEfficiency(resultWithOperations([readEntry, listSource]), target), 0.5);

	const noCalls: IMultiturnResult = resultWithOperations([]);
	const noOperations: TMultiturnTarget = { ...target, expectedOperations: [] };
	assert.equal(toolCallEfficiency(noCalls, target), 0);
	assert.equal(toolCallEfficiency(noCalls, noOperations), 1);
	assert.equal(toolCallEfficiency(partial, noOperations), 0);
}

void test("toolCallEfficiency 区分调用效率与任务完成度，并覆盖重复、逆序和零调用", testToolCallEfficiency);

/** 验证任意一步调用禁用工具都会扣分 */
function testForbiddenTools(): void {
	const output: IMultiturnResult = resultWithOperations([listSource, readEntry]);
	const restricted: TMultiturnTarget = { ...target, forbiddenTools: ["readFile"] };
	assert.equal(toolsAvoided(output, restricted), 0);
	assert.equal(toolsAvoided(resultWithOperations([]), restricted), 1);
	assert.equal(toolsAvoided(output, { ...target, forbiddenTools: [] }), 1);
}

void test("toolsAvoided 检查全部步骤中的禁用工具并支持空列表", testForbiddenTools);

/** 验证每个命中的禁用工具只报告一次 */
function testForbiddenToolNames(): void {
	const output: IMultiturnResult = resultWithOperations([listRoot, listSource, readEntry]);
	const rules: TMultiturnTarget = { ...target, forbiddenTools: ["listFiles", "listFiles", "readFile"] };
	assert.deepEqual(getForbiddenToolsUsed(output, rules), ["listFiles", "readFile"]);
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
	const output: IMultiturnResult = resultWithOperations([readEntry]);
	output.toolCallOrder.unshift("readFile");
	output.steps.push({
		text: "",
		toolCalls: [
			{ toolName: "readFile", toolCallId: "absent", args: { path: "missing.ts" } },
			{ toolName: "readFile", toolCallId: "entry", args: { path: "src/index.ts" } },
		],
		toolResults: [
			{ toolName: "readFile", toolCallId: "entry", result: {
				status: "ok", path: "src/index.ts", lines: [{ line: 1, text: "App.run();" }],
			} },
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
		referenceResults: target.referenceResults,
		finalResponse: output.text,
	});
}

void test("outputQuality 向裁判传入 Node.js 对话历史、实际工具记录和参考答案", testJudgeScore);

/** 验证一次裁判调用返回原始分数与评分理由 */
async function testJudgeResult(): Promise<void> {
	const model: MockLanguageModelV2 = createJudgeModel(8.5);
	const score: TJudgeResult = await judgeOutputQuality(
		model, resultWithOperations([listSource, readEntry]), target, { prompt: target.originalTask },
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
	const output: IMultiturnResult = resultWithOperations([]);
	/** 使用缺少 target 的用例计算顺序分 */
	function scoreWithoutTarget(): number {
		return operationOrder(output);
	}

	assert.throws(scoreWithoutTarget, /缺少评分目标/);
	await assert.rejects(outputQuality(model, output), /缺少评分目标/);
	await assert.rejects(outputQuality(model, output, target), /缺少输入对话/);
	assert.equal(model.doGenerateCalls.length, 0);
	await assert.rejects(outputQuality(model, output, target, { prompt: target.originalTask }), /无效评分/);
}

void test("缺少 target 或 LLM judge 分数越界时报告错误", testScoringErrors);
