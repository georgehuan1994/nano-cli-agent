import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, relative } from "node:path";
import { type Mock, test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";

import type { evaluate } from "@lmnr-ai/lmnr";
import type { LanguageModel } from "ai";
import { MockLanguageModelV2 } from "ai/test";

import { readOpenAIConfig } from "../src/agent/config.js";
import type { TEvalSuite } from "../src/eval/dataset.js";
import { shouldOpenReport } from "../src/eval/openReport.js";
import { ReportedEvaluationError, runLocalEvaluation } from "../src/eval/runLocalSuite.js";
import { loadSingleCases, parseEvalCases, type TEvalCase, type TEvalTarget } from "../src/eval/single/cases.js";
import { scoreSelection } from "../src/eval/single/scoring.js";
import { readLaminarConfig } from "../src/laminar.js";

type TEvaluate = typeof evaluate<TEvalCase["data"], TEvalTarget, string[]>;
type TModelReply = Awaited<ReturnType<MockLanguageModelV2["doGenerate"]>>;

/**
 * 在测试结束时移除其专属的 Markdown 报告目录
 * @param context 管理临时目录的测试上下文
 */
function createReportDirectory(context: TestContext): string {
	const directory: string = mkdtempSync(join(tmpdir(), "selection-report-"));
	/** 清理本测试生成的报告 */
	function clean(): void {
		rmSync(directory, { recursive: true, force: true });
	}

	context.after(clean);
	return directory;
}

/** 在只检查报告文件的测试中抑制终端进度输出 */
function discardProgress(): boolean {
	return true;
}

/** 检查桌面查看器所需的图形会话和 CI 条件 */
function viewerEnvironment(): void {
	assert.equal(shouldOpenReport("linux", {}), false);
	assert.equal(shouldOpenReport("linux", { DISPLAY: ":0" }), true);
	assert.equal(shouldOpenReport("linux", { CI: "false", WAYLAND_DISPLAY: "wayland-0" }), true);
	assert.equal(shouldOpenReport("linux", { CI: "true", DISPLAY: ":0" }), false);
	assert.equal(shouldOpenReport("win32", {}), true);
	assert.equal(shouldOpenReport("darwin", { CI: "true" }), false);
}

void test("shouldOpenReport 识别 Linux 的 X11 和 Wayland 桌面，并跳过 CI", viewerEnvironment);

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

/**
 * 检查首条模型请求失败时的报告及终端状态
 * @param context 管理输出流替身和报告目录的测试上下文
 */
async function stopOnModelFailure(context: TestContext): Promise<void> {
	const directory: string = createReportDirectory(context);
	let terminal: string = "";
	/** 模拟工具选择服务报错 */
	function rejectRequest(): never {
		throw new Error("test model failed");
	}

	/**
	 * 记录命令失败时的进度输出
	 * @param chunk 写到标准错误流的内容
	 */
	function write(chunk: string | Uint8Array): boolean {
		terminal += String(chunk);
		return true;
	}

	context.mock.method(process.stderr, "write", write);
	const model: MockLanguageModelV2 = new MockLanguageModelV2({ doGenerate: rejectRequest });
	await assert.rejects(runLocalEvaluation(["file-tools"], model, {
		modelName: "test-model", reportDirectory: directory, interactive: false,
	}), /模型请求失败/);
	assert.equal(model.doGenerateCalls.length, 1);
	const files: string[] = readdirSync(directory);
	assert.equal(files.length, 1);
	assert.ok(files[0]);
	const report: string = readFileSync(join(directory, files[0]), "utf8");
	assert.match(report, /评估中止/);
	assert.match(report, /read-package-json/);
	assert.match(report, /任务执行/);
	assert.match(report, /模型请求失败/);
	assert.doesNotMatch(report, /list-src-directory|工具选择均分/);
	assert.match(report, /尚无已完成的套件/);
	assert.match(terminal, /0\/9/);
	assert.ok(terminal.includes(files[0]));
}

void test("模型请求失败时，runLocalEvaluation 保留首条用例的中止信息并停止执行", stopOnModelFailure);

/**
 * 经由 CLI 路由运行本地评估，在临时目录中检查报告内容与查看器调用
 * @param context 管理模块替身、临时目录和终端输出的测试上下文
 */
async function runCliScenarios(context: TestContext): Promise<void> {
	const directory: string = createReportDirectory(context);
	const reports: string[] = [];
	const viewedReports: string[] = [];
	const laminarCalls: TEvalSuite[] = [];
	let terminal: string = "";
	let failModel: boolean = false;
	let failViewer: boolean = false;

	/** 创建同时支持任务回复和裁判评分的本地模型 */
	function createModel(): MockLanguageModelV2 {
		/**
		 * 根据请求的响应格式区分 Agent 和裁判
		 * @param request 模型请求及其输出格式
		 */
		async function generate(request: Parameters<MockLanguageModelV2["doGenerate"]>[0]): Promise<TModelReply> {
			if (failModel) {
				throw new Error("模拟网关失败");
			}

			const text: string = request.responseFormat?.type === "json"
				? JSON.stringify({ score: 8, reason: "CLI 裁判评语" })
				: "CLI 模拟最终回复";
			return {
				content: [{ type: "text", text }], finishReason: "stop", warnings: [],
				usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
			};
		}

		return new MockLanguageModelV2({ doGenerate: generate });
	}

	/**
	 * 在临时目录中调用生产代码生成报告
	 * @param suites CLI 解析出的套件
	 * @param model 用于评估的模型替身
	 * @param options CLI 传入的模型名称等运行信息
	 */
	async function runInDirectory(
		suites: readonly TEvalSuite[],
		model: LanguageModel,
		options: Parameters<typeof runLocalEvaluation>[2],
	): Promise<string> {
		const report: string = await runLocalEvaluation(suites, model, { ...options, reportDirectory: directory });
		reports.push(report);
		return report;
	}

	/**
	 * 在查看器收到路径时检查该次评估已经返回且汇总已经落盘
	 * @param path CLI 交给系统查看器的报告路径
	 */
	async function viewReport(path: string): Promise<void> {
		if (path === reports.at(-1) && /^## 汇总$/m.test(readFileSync(path, "utf8"))) {
			viewedReports.push(path);
		}

		if (failViewer) {
			throw new Error("模拟查看器启动失败");
		}
	}

	/**
	 * 记录上报模式选择的套件
	 * @param suite CLI 解析出的套件名
	 */
	async function recordLaminar(suite: TEvalSuite): Promise<void> {
		laminarCalls.push(suite);
	}

	/**
	 * 收集标准错误流中的状态行
	 * @param chunk 本次写入的内容
	 */
	function recordError(chunk: string | Uint8Array): boolean {
		terminal += String(chunk);
		return true;
	}

	/**
	 * 用新模块实例执行 CLI，复用当前测试内的模型替身
	 * @param args 传给 eval 子命令的参数
	 * @param scenario 区分各次 ESM 导入的标识
	 */
	async function invoke(args: readonly string[], scenario: string): Promise<void> {
		process.argv = [...process.argv.slice(0, 2), "eval", ...args];
		await import(`../src/cli.ts?${scenario}`);
	}

	context.mock.module(new URL("../src/agent/config.ts", import.meta.url), {
		namedExports: { createOpenAIModel: createModel, readOpenAIConfig },
	});
	context.mock.module(new URL("../src/eval/runLocalSuite.ts", import.meta.url), {
		namedExports: { runLocalEvaluation: runInDirectory, ReportedEvaluationError },
	});
	const viewer: Mock<typeof viewReport> = context.mock.fn(viewReport);
	context.mock.module(new URL("../src/eval/openReport.ts", import.meta.url), {
		namedExports: { shouldOpenReport, openReportInViewer: viewer },
	});
	context.mock.module(new URL("../src/eval/runLaminarSuite.ts", import.meta.url), {
		namedExports: { runLaminarSuite: recordLaminar },
	});
	// 模块 mock 会异步写 Node 警告，待它们输出后只捕获 CLI 的进度
	await setImmediate();
	context.mock.method(process.stderr, "write", recordError);
	const standardOutput: Mock<typeof process.stdout.write> = context.mock.method(process.stdout, "write");
	const { argv, env, exitCode }: NodeJS.Process = process;
	try {
		process.env = {
			...env,
			CI: "true",
			DISPLAY: ":99",
			OPENAI_BASE_URL: "http://127.0.0.1:1",
			OPENAI_API_KEY: "test-key",
			OPENAI_MODEL: "test-model",
			LMNR_PROJECT_API_KEY: "test-project-key",
		};
		await invoke([], "default");
		assert.equal(process.exitCode, exitCode);
		assert.equal(reports.length, 1);
		assert.ok(reports[0]);
		const fullReport: string = readFileSync(reports[0], "utf8");
		assert.match(fullReport, /## file-tools[\s\S]+?## shell-tools[\s\S]+?## agent-multiturn/);
		assert.match(fullReport, /## 汇总/);
		assert.match(fullReport, /CLI 模拟最终回复/);
		assert.match(fullReport, /CLI 裁判评语/);
		assert.ok(terminal.includes(relative(process.cwd(), reports[0])));
		assert.match(terminal, /^file-tools .+9\/9.+完成$/m);
		assert.match(terminal, /^shell-tools .+9\/9.+完成$/m);
		assert.match(terminal, /^agent-multiturn .+3\/3.+完成.+\.md$/m);
		assert.equal(terminal.trimEnd().split("\n").length, 3, terminal);
		assert.doesNotMatch(terminal, /\r|\u001b/);
		assert.equal(viewer.mock.callCount(), 0);

		delete process.env["CI"];
		await invoke(["shell-tools"], "single");
		assert.equal(reports.length, 2);
		assert.ok(reports[1]);
		const singleReport: string = readFileSync(reports[1], "utf8");
		assert.match(singleReport, /## shell-tools/);
		assert.doesNotMatch(singleReport, /^## (file-tools|agent-multiturn)/m);
		assert.ok(terminal.includes(relative(process.cwd(), reports[1])));
		assert.deepEqual(viewedReports, [reports[1]]);
		assert.equal(viewer.mock.callCount(), 1);

		terminal = "";
		failViewer = true;
		await invoke(["agent-multiturn"], "multiturn");
		failViewer = false;
		assert.equal(process.exitCode, exitCode);
		assert.equal(reports.length, 3);
		assert.ok(reports[2]);
		const multiReport: string = readFileSync(reports[2], "utf8");
		assert.match(multiReport, /^## agent-multiturn$/m);
		assert.match(multiReport, /^#### 裁判评语/m);
		assert.doesNotMatch(multiReport, /^## (file-tools|shell-tools)/m);
		assert.ok(terminal.includes(relative(process.cwd(), reports[2])));
		assert.match(terminal, /自动打开/);
		assert.deepEqual(viewedReports, [reports[1], reports[2]]);
		assert.equal(viewer.mock.callCount(), 2);
		assert.doesNotMatch(terminal, /CLI 模拟最终回复|CLI 裁判评语/);
		for (const { arguments: [chunk] } of standardOutput.mock.calls) {
			if (typeof chunk === "string") {
				assert.doesNotMatch(chunk, /CLI 模拟最终回复|CLI 裁判评语/);
			}
		}

		await invoke([], "desktop-default");
		assert.equal(reports.length, 4);
		assert.ok(reports[3] && isAbsolute(reports[3]));
		assert.deepEqual(viewedReports, reports.slice(1));
		assert.equal(viewer.mock.callCount(), 3);
		await invoke(["--lmnr"], "laminar-default");
		await invoke(["--lmnr", "agent-multiturn"], "laminar-single");
		assert.deepEqual(laminarCalls, ["file-tools", "shell-tools", "agent-multiturn", "agent-multiturn"]);
		assert.equal(readdirSync(directory).length, 4);
		assert.equal(viewer.mock.callCount(), 3);

		failModel = true;
		terminal = "";
		await invoke(["file-tools"], "failed");
		assert.equal(process.exitCode, 1);
		assert.equal(readdirSync(directory).length, 5);
		assert.match(terminal, /0\/9/);
		assert.equal(terminal.trimEnd().split("\n").length, 1);
		assert.equal(viewer.mock.callCount(), 3);
	} finally {
		process.argv = argv;
		process.env = env;
		process.exitCode = exitCode;
	}
}

void test("CLI 默认三套写入一份 Markdown，指定单套独立运行，Laminar 走上报分支", runCliScenarios);

/** 创建每个用例均选择同一组文件工具的模型 */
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
	context.mock.method(process.stderr, "write", discardProgress);
	const reportPath: string = await runLocalEvaluation(["file-tools"], localModel, {
		modelName: "mock-model", reportDirectory: createReportDirectory(context), interactive: false,
	});
	const report: string = readFileSync(reportPath, "utf8");
	assert.equal(localModel.doGenerateCalls.length, cases.length);
	assert.equal(evaluate.mock.callCount(), 0);
	assert.equal(getTracer.mock.callCount(), 0);

	const { runLaminarSuite } = await import("../src/eval/runLaminarSuite.js");
	const laminarModel = createMockModel();
	await runLaminarSuite("file-tools", laminarModel, runOptions);
	assert.equal(laminarModel.doGenerateCalls.length, cases.length);
	assert.equal(getTracer.mock.callCount(), cases.length);
	const rows: RegExpMatchArray[] = [...report.matchAll(/^\| `[^\n]*$/gm)];
	assert.equal(rows.length, cases.length);
	let total: number = 0;
	for (const [index, row] of rows.entries()) {
		const example: TEvalCase | undefined = cases[index];
		const score: number | undefined = reportedScores[index];
		assert.ok(example && score !== undefined);
		const [, id, category, prompt, rules, selection, recordedScore]: string[] = row[0].split("|");
		assert.ok(id && category && prompt && rules && selection && recordedScore);
		assert.equal(id.trim(), `\`${example.taskId}\``);
		assert.ok(category.includes(example.target.category));
		assert.ok(prompt.includes(example.data.prompt));
		const expected: readonly string[] = example.target.category === "negative"
			? example.target.forbiddenTools
			: example.target.expectedTools;
		for (const name of expected) {
			assert.ok(rules.includes(`\`${name}\``));
		}

		assert.equal(selection.trim(), "`readFile`、`listFiles`");
		assert.equal(recordedScore.trim(), score.toFixed(2));
		total += score;
	}

	assert.ok(report.includes(`工具选择均分 ${(total / cases.length).toFixed(2)}`));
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

/**
 * 验证同一毫秒启动的多次评估各自写入独立的报告
 * @param context 管理时钟替身及临时目录的测试上下文
 */
async function keepEveryReport(context: TestContext): Promise<void> {
	const directory: string = createReportDirectory(context);
	context.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 6) });
	context.mock.method(process.stderr, "write", discardProgress);
	/**
	 * 使用不同模型名称区分文件内容
	 * @param modelName 写入该次报告的模型标识
	 */
	function run(modelName: string): Promise<string> {
		return runLocalEvaluation(["file-tools"], createMockModel(), {
			modelName, reportDirectory: directory, interactive: false,
		});
	}

	const first: string = await run("first-run");
	const before: string = readFileSync(first, "utf8");
	const [second, third]: [string, string] = await Promise.all([run("concurrent-a"), run("concurrent-b")]);
	assert.equal(new Set([first, second, third]).size, 3);
	assert.equal(readdirSync(directory).length, 3);
	assert.equal(readFileSync(first, "utf8"), before);
	assert.match(readFileSync(second, "utf8"), /concurrent-a/);
	assert.match(readFileSync(third, "utf8"), /concurrent-b/);
	for (const path of [first, second, third]) {
		assert.ok(isAbsolute(path));
		assert.match(basename(path), /file-tools.*\.md$/);
	}
}

void test("相同时间的串行与并发 runLocalEvaluation 分别保留各自的 Markdown 报告", keepEveryReport);
