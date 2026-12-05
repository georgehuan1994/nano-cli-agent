import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { type Mock, test, type TestContext } from "node:test";

import type { evaluate } from "@lmnr-ai/lmnr";
import { MockLanguageModelV2 } from "ai/test";

import {
	loadMultiCases,
	parseMultiturnCases,
	type TMultiturnCase,
	type TMultiturnTarget,
} from "../src/eval/multi/cases.js";
import { type IMultiturnResult, runMultiturnCase } from "../src/eval/multi/executor.js";
import { runLocalSuite } from "../src/eval/runLocalSuite.js";

type TModelReply = Awaited<ReturnType<MockLanguageModelV2["doGenerate"]>>;
type TModelPrompt = Parameters<MockLanguageModelV2["doGenerate"]>[0]["prompt"];
type TEvaluate = typeof evaluate<TMultiturnCase["data"], TMultiturnTarget, IMultiturnResult>;

/**
 * 生成一轮模型的工具调用
 * @param toolName 模型选择的工具
 * @param args 本轮调用参数
 * @param toolCallId 用于关联工具结果的调用 ID
 */
function toolReply(toolName: string, args: Record<string, string>, toolCallId: string): TModelReply {
	return {
		content: [{ type: "tool-call", toolCallId, toolName, input: JSON.stringify(args) }],
		finishReason: "tool-calls",
		usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
		warnings: [],
	};
}

/**
 * 生成一轮模型的文本回答
 * @param text 模拟 Agent 或评分模型返回的文本
 */
function textReply(text: string): TModelReply {
	return {
		content: [{ type: "text", text }],
		finishReason: "stop",
		usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
		warnings: [],
	};
}

/** 核对参考数据的类别、顺序与用例约束 */
function validateCases(): void {
	const cases: TMultiturnCase[] = loadMultiCases();
	const categories: string[] = [];
	for (const example of cases) {
		categories.push(example.target.category);
		for (const [name, result] of Object.entries(example.target.mockToolResults)) {
			assert.equal(result, example.data.mockTools[name]?.mockReturn);
		}
	}

	assert.deepEqual(categories, ["task-completion", "conversation-continuation", "negative"]);
	assert.ok(cases[0]);
	const example: TMultiturnCase = cases[0];

	/** 尝试加载重复用例 */
	function duplicateCase(): void {
		parseMultiturnCases([example, example]);
	}

	/** 尝试加载同时使用两种输入格式的用例 */
	function ambiguousInput(): void {
		parseMultiturnCases([
			{ ...example, data: { ...example.data, messages: [{ role: "user", content: "读一下 README。" }] } },
		]);
	}

	/** 尝试加载没有任何可执行步骤的用例 */
	function zeroSteps(): void {
		parseMultiturnCases([{ ...example, data: { ...example.data, config: { maxSteps: 0 } } }]);
	}

	assert.throws(duplicateCase);
	assert.throws(ambiguousInput);
	assert.throws(zeroSteps);
}

void test("agent-multiturn 加载三种场景并拒绝重复 taskId、输入冲突和无效 maxSteps", validateCases);

/** 检查预填消息、工具结果和最终回复在模型请求之间的传递 */
async function continueConversation(): Promise<void> {
	const example: TMultiturnCase | undefined = loadMultiCases()[1];
	assert.ok(example && "messages" in example.data && example.data.messages);
	const reply: string = "src/index.ts 导入 App 后执行 App.run()。";
	const model: MockLanguageModelV2 = new MockLanguageModelV2({
		doGenerate: [
			toolReply("listFiles", { directory: "src" }, "list"),
			toolReply("readFile", { path: "src/index.ts" }, "read"),
			textReply(reply),
		],
	});
	const output: IMultiturnResult = await runMultiturnCase(model, example.data);
	assert.equal(model.doGenerateCalls.length, 3);

	// 只取末尾的对话消息，让执行器可以在其前面放置 system 提示词
	const history: TModelPrompt | undefined = model.doGenerateCalls[0]?.prompt.slice(-example.data.messages.length);
	for (const [index, expected] of example.data.messages.entries()) {
		const actual: TModelPrompt[number] | undefined = history?.[index];
		assert.ok(actual && actual.role !== "system");
		assert.equal(actual.role, expected.role);
		assert.ok(actual.content[0]?.type === "text");
		assert.equal(actual.content[0].text, expected.content);
	}

	for (const [step, name, id] of [[1, "listFiles", "list"], [2, "readFile", "read"]] as const) {
		const message: TModelPrompt[number] | undefined = model.doGenerateCalls[step]?.prompt.at(-1);
		assert.ok(message?.role === "tool");
		assert.ok(message.content[0]);
		assert.equal(message.content[0].toolCallId, id);
		assert.equal(message.content[0].toolName, name);
		assert.equal(message.content[0].output.value, example.data.mockTools[name]?.mockReturn);
	}

	assert.deepEqual(output.toolCallOrder, ["listFiles", "readFile"]);
	assert.deepEqual(output.steps[1]?.toolCalls, [{ toolName: "readFile", args: { path: "src/index.ts" } }]);
	assert.equal(output.text, reply);
}

void test("预填对话保留 user 和 assistant 消息，后续模型请求收到每一步的 mock 工具结果", continueConversation);

/** 检查连续调用同一工具时的终止条件和调用顺序 */
async function stopAtStepLimit(): Promise<void> {
	const example: TMultiturnCase | undefined = loadMultiCases()[0];
	assert.ok(example);
	const model: MockLanguageModelV2 = new MockLanguageModelV2({
		doGenerate: [
			toolReply("readFile", { path: "package.json" }, "read-1"),
			toolReply("readFile", { path: "package.json" }, "read-2"),
			textReply("超过 maxSteps 才会生成的回答"),
		],
	});
	const output: IMultiturnResult = await runMultiturnCase(model, { ...example.data, config: { maxSteps: 2 } });
	assert.equal(model.doGenerateCalls.length, 2);
	assert.equal(output.steps.length, 2);
	assert.deepEqual(output.toolCallOrder, ["readFile", "readFile"]);
	assert.deepEqual(output.toolsUsed, ["readFile"]);
	assert.equal(output.text, "");
}

void test("达到 maxSteps 时停止请求，toolCallOrder 保留同一工具的重复调用", stopAtStepLimit);

/** 按数据集顺序提供 Agent 决策和评分模型的 JSON 回复 */
function createSuiteModel(): MockLanguageModelV2 {
	const judgment: TModelReply = textReply(JSON.stringify({ score: 8, reason: "mock 评分" }));
	return new MockLanguageModelV2({
		doGenerate: [
			// 第一题选择禁用的 shell，后两题按指定顺序使用工具
			toolReply("shell", { command: "cat package.json" }, "shell"),
			textReply("项目名是 ai-agent-course。"),
			judgment,
			toolReply("listFiles", { directory: "src" }, "list"),
			toolReply("readFile", { path: "src/index.ts" }, "read"),
			textReply("src/index.ts 调用 App.run()。"),
			judgment,
			toolReply("listFiles", { directory: "src" }, "list"),
			textReply("src 下有 index.ts、App.tsx 和 components/。"),
			judgment,
		],
	});
}

/**
 * 核对本地输出、Laminar 执行器和三个评估指标
 * @param context 当前测试的模块 mock 上下文
 */
async function reportMultiturnScores(context: TestContext): Promise<void> {
	const lines: string[] = [];
	const cases: TMultiturnCase[] = loadMultiCases();
	let tracerCalls: number = 0;
	/**
	 * 记录本地每条输出
	 * @param chunk 写入 CLI 的文本
	 */
	function write(chunk: string): void {
		lines.push(chunk);
	}

	await runLocalSuite("agent-multiturn", createSuiteModel(), write);
	assert.equal(lines.length, 5);
	assert.match(lines[1] ?? "", /toolOrder=0\.00 toolsAvoided=0\.00 outputQuality=0\.80/);
	assert.match(lines[2] ?? "", /toolOrder=1\.00 toolsAvoided=1\.00 outputQuality=0\.80/);
	assert.match(lines[3] ?? "", /toolOrder=1\.00 toolsAvoided=1\.00 outputQuality=0\.80/);
	assert.match(lines[4] ?? "", /toolOrder=0\.67 toolsAvoided=0\.67 outputQuality=0\.80/);

	/**
	 * 让本地 mock 逐条执行 Laminar 收到的用例与评分器
	 * @param options 套件注册的执行器、评估器及用例
	 */
	async function evaluateLocally(options: Parameters<TEvaluate>[0]): ReturnType<TEvaluate> {
		assert.ok(Array.isArray(options.data));
		assert.equal(options.data.length, cases.length);
		assert.equal(options.groupName, "nano-cli-agent-multiturn");
		assert.equal(options.name, "agent-multiturn (mock-model)");
		assert.deepEqual(options.metadata, {
			suite: "agent-multiturn",
			model: "mock-model",
			datasetVersion: createHash("sha256").update(JSON.stringify(cases)).digest("hex"),
			scoringVersion: "multiturn-v1",
		});
		assert.equal(tracerCalls, 0);
		assert.deepEqual(Object.keys(options.evaluators).sort(), ["outputQuality", "toolOrder", "toolsAvoided"]);
		for (const [index, { data, target, taskId, metadata }] of options.data.entries()) {
			const example: TMultiturnCase | undefined = cases[index];
			assert.ok(example);
			assert.equal(taskId, example.taskId);
			assert.deepEqual(metadata, { ...example.metadata, category: example.target.category });
			const output: IMultiturnResult = await options.executor(data);
			assert.equal(tracerCalls, 2 * index + 1);
			const line: string = lines[index + 1] ?? "";
			assert.ok(line.includes(output.toolCallOrder.join(" → ")), taskId);
			for (const [name, evaluator] of Object.entries(options.evaluators)) {
				assert.ok(typeof evaluator === "function");
				const previousCalls: number = tracerCalls;
				const score: unknown = await evaluator(output, target);
				assert.equal(tracerCalls - previousCalls, Number(name === "outputQuality"));
				assert.ok(typeof score === "number");
				assert.ok(line.includes(`${name}=${score.toFixed(2)}`), taskId);
			}
		}

		return { averageScores: {}, projectId: "mock-project", evaluationId: "mock-run", url: "mock-url" };
	}

	/** 记录执行器和 judge 取得 tracer 的时机 */
	function getTracer(): undefined {
		tracerCalls++;
		return undefined;
	}

	/** 模拟不需要关闭的 SDK 实例 */
	function initialized(): boolean {
		return false;
	}

	const mockEvaluate: Mock<typeof evaluateLocally> = context.mock.fn(evaluateLocally);
	context.mock.module("@lmnr-ai/lmnr", {
		namedExports: { evaluate: mockEvaluate, getTracer, Laminar: { initialized } },
	});
	const laminar: typeof import("../src/eval/runLaminarSuite.js") = await import("../src/eval/runLaminarSuite.js");
	await laminar.runLaminarSuite("agent-multiturn", createSuiteModel(), {
		modelName: "mock-model",
		laminarConfig: { projectApiKey: "test-key", instrumentModules: {} },
	});
	assert.equal(mockEvaluate.mock.callCount(), 1);
}

void test("本地与 Laminar 对相同会话报告一致的三个指标，并区分 shell 误用与回答质量", reportMultiturnScores);
