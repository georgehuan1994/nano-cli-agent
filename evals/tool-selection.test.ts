import assert from "node:assert/strict";
import { test } from "node:test";

import type { evaluate } from "@lmnr-ai/lmnr";
import { MockLanguageModelV2 } from "ai/test";

import type { TEvalSuite } from "../src/eval/dataset.js";
import { runLocalSuite } from "../src/eval/runLocalSuite.js";
import { loadSingleCases, parseEvalCases, type TEvalCase, type TEvalTarget } from "../src/eval/single/cases.js";
import { scoreSelection } from "../src/eval/single/scoring.js";
import { readLaminarConfig } from "../src/laminar.js";

type TEvaluate = typeof evaluate<TEvalCase["data"], TEvalTarget, string[]>;

test("golden、secondary 和 negative 按原有规则评分", () => {
	assert.equal(
		scoreSelection({ category: "golden", expectedTools: ["readFile"] }, new Set(["readFile", "listFiles"])),
		1,
	);
	assert.equal(scoreSelection({ category: "golden", expectedTools: ["readFile"] }, new Set(["listFiles"])), 0);
	assert.equal(
		scoreSelection({ category: "secondary", expectedTools: ["readFile", "listFiles"] }, new Set(["readFile"])),
		2 / 3,
	);
	assert.equal(scoreSelection({ category: "secondary", expectedTools: ["readFile"] }, new Set()), 0);
	assert.equal(scoreSelection({ category: "negative", forbiddenTools: ["deleteFile"] }, new Set(["deleteFile"])), 0);
	assert.equal(scoreSelection({ category: "negative", forbiddenTools: ["deleteFile"] }, new Set(["readFile"])), 1);
});

test("file-tools 和 shell-tools 加载后保留稳定的 taskId", () => {
	const fileCases = loadSingleCases("file-tools");
	const shellCases = loadSingleCases("shell-tools");
	assert.equal(fileCases.length, 9);
	assert.equal(shellCases.length, 9);
	assert.ok(fileCases.some(({ taskId }) => taskId === "read-package-json"));
	assert.ok(shellCases.some(({ taskId }) => taskId === "run-tests"));
});

test("拒绝无效 taskId、未知工具和不在候选列表中的目标工具", () => {
	const [example] = loadSingleCases("file-tools");
	assert.ok(example);
	assert.throws(() => parseEvalCases([example, example]), /用例 ID 重复/);
	assert.throws(() => parseEvalCases([{ ...example, taskId: " " }]), /taskId/);
	assert.throws(() => parseEvalCases([{ ...example, data: { ...example.data, tools: ["unknownTool"] } }]), /tools/);
	const data = { ...example.data, tools: ["listFiles"] };
	assert.throws(() => parseEvalCases([{ ...example, data }]), /目标工具不在候选列表中/);
	const target = { category: "negative", forbiddenTools: ["deleteFile"] };
	assert.throws(() => parseEvalCases([{ ...example, data, target }]), /目标工具不在候选列表中/);
});

test("模型请求失败时，runLocalSuite 立即停止本地评估", async () => {
	const model = new MockLanguageModelV2({
		doGenerate: () => {
			throw new Error("test model failed");
		},
	});
	const output: string[] = [];
	await assert.rejects(
		runLocalSuite("file-tools", model, (chunk) => {
			output.push(chunk);
		}),
		/模型请求失败/,
	);
	assert.equal(model.doGenerateCalls.length, 1);
	assert.deepEqual(output, ["\nfile-tools\n"]);
});

test("统一 CLI 默认运行三套评估，也支持指定单套", async (context) => {
	const calls: string[] = [];
	context.mock.module(new URL("../src/eval/runLocalSuite.ts", import.meta.url), {
		namedExports: {
			runLocalSuite: async (suite: TEvalSuite) => {
				calls.push(`local:${suite}`);
			},
		},
	});
	context.mock.module(new URL("../src/eval/runLaminarSuite.ts", import.meta.url), {
		namedExports: {
			runLaminarSuite: async (suite: TEvalSuite) => {
				calls.push(`laminar:${suite}`);
			},
		},
	});

	const { argv, env, exitCode } = process;
	try {
		process.env = {
			...env,
			OPENAI_BASE_URL: "http://127.0.0.1:1",
			OPENAI_API_KEY: "test-key",
			OPENAI_MODEL: "test-model",
			LMNR_PROJECT_API_KEY: "test-project-key",
		};
		const scenarios = [
			{ args: [], expected: ["local:file-tools", "local:shell-tools", "local:agent-multiturn"] },
			{ args: ["file-tools"], expected: ["local:file-tools"] },
			{ args: ["agent-multiturn"], expected: ["local:agent-multiturn"] },
			{ args: ["--lmnr"], expected: ["laminar:file-tools", "laminar:shell-tools", "laminar:agent-multiturn"] },
			{ args: ["--lmnr", "shell-tools"], expected: ["laminar:shell-tools"] },
			{ args: ["--lmnr", "agent-multiturn"], expected: ["laminar:agent-multiturn"] },
		];
		for (const [index, { args, expected }] of scenarios.entries()) {
			process.argv = [...argv.slice(0, 2), "eval", ...args];
			await import(`../src/cli.ts?scenario=${index}`);
			assert.equal(process.exitCode, exitCode);
			assert.deepEqual(calls.splice(0), expected);
		}
	} finally {
		process.argv = argv;
		process.env = env;
		process.exitCode = exitCode;
	}
});

function createMockModel(): MockLanguageModelV2 {
	return new MockLanguageModelV2({
		doGenerate: {
			content: ["readFile", "listFiles", "readFile"].map((toolName, index) => ({
				type: "tool-call",
				toolCallId: `call-${index}`,
				toolName,
				input: '{"path":"fixture.txt"}',
			})),
			finishReason: "tool-calls",
			usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
			warnings: [],
		},
	});
}

test("Laminar 上报的分数与本地一致，并区分 SDK 错误与零分", async (context) => {
	const cases = loadSingleCases("file-tools");
	const laminarConfig = readLaminarConfig({ LMNR_PROJECT_API_KEY: " test-project-key " });
	assert.ok(laminarConfig);
	const runOptions = { modelName: "mock-model", laminarConfig };
	const sdkResult = { averageScores: {}, projectId: "test-project", evaluationId: "test-evaluation", url: "test-url" };
	const reportedScores: number[] = [];
	let initialized = false;
	const shutdown = context.mock.fn(async () => {
		initialized = false;
	});
	const getTracer = context.mock.fn(() => undefined);
	const evaluate = context.mock.fn(async (options: Parameters<TEvaluate>[0]): ReturnType<TEvaluate> => {
		initialized = true;
		assert.ok(Array.isArray(options.data));
		assert.deepEqual(
			options.data.map(({ taskId }) => taskId),
			cases.map(({ taskId }) => taskId),
		);
		assert.equal(options.groupName, "nano-cli-agent-tool-selection-file-tools");
		assert.equal(options.name, "file-tools (mock-model)");
		const { scoringVersion, datasetVersion } = options.metadata ?? {};
		assert.equal(scoringVersion, "selection-v1");
		assert.match(String(datasetVersion), /^[a-f0-9]{64}$/);
		assert.deepEqual(options.config, {
			projectApiKey: "test-project-key",
			concurrencyLimit: 1,
			trials: 1,
			instrumentModules: {},
		});

		const { tool_selection_score: evaluator } = options.evaluators;
		assert.ok(typeof evaluator === "function");
		for (const { data, target, metadata } of options.data) {
			const { category } = metadata ?? {};
			assert.equal(category, target?.category);
			const output = await options.executor(data);
			assert.equal(JSON.stringify(output), '["readFile","listFiles"]');
			const score = await evaluator(output, target);
			assert.ok(typeof score === "number");
			reportedScores.push(score);
		}

		await shutdown();
		return sdkResult;
	});
	context.mock.module("@lmnr-ai/lmnr", {
		namedExports: { evaluate, getTracer, Laminar: { initialized: () => initialized, shutdown } },
	});

	const localModel = createMockModel();
	const localOutput: string[] = [];
	await runLocalSuite("file-tools", localModel, (chunk) => {
		localOutput.push(chunk);
	});
	assert.equal(localModel.doGenerateCalls.length, cases.length);
	assert.equal(evaluate.mock.callCount(), 0);
	assert.equal(getTracer.mock.callCount(), 0);

	const { runLaminarSuite } = await import("../src/eval/runLaminarSuite.js");
	const laminarModel = createMockModel();
	await runLaminarSuite("file-tools", laminarModel, runOptions);
	assert.equal(laminarModel.doGenerateCalls.length, cases.length);
	assert.equal(getTracer.mock.callCount(), cases.length);
	assert.equal(localOutput[0], "\nfile-tools\n");
	assert.deepEqual(
		localOutput.slice(1, -1),
		reportedScores.map((score, index) => {
			const example = cases[index];
			assert.ok(example);
			return `[${example.target.category}] ${score.toFixed(2)} ${example.metadata.description} 选择：readFile, listFiles\n`;
		}),
	);
	const total = reportedScores.reduce((sum, score) => sum + score, 0);
	assert.equal(localOutput.at(-1), `平均分：${(total / cases.length).toFixed(2)}（${cases.length} 条）\n`);
	assert.ok(reportedScores.includes(0));
	assert.equal(shutdown.mock.callCount(), 1);

	evaluate.mock.mockImplementationOnce(async () => {
		initialized = true;
		return { ...sdkResult, errorMessage: "test upload failed" };
	});
	await assert.rejects(runLaminarSuite("file-tools", createMockModel(), runOptions), /test upload failed/);
	assert.equal(shutdown.mock.callCount(), 2);
	assert.equal(initialized, false);
});
