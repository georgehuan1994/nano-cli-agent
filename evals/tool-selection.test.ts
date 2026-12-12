import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, relative } from "node:path";
import { type Mock, test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";

import type { evaluate } from "@lmnr-ai/lmnr";
import type { LanguageModel } from "ai";
import { MockLanguageModelV2 } from "ai/test";

import { normalizeOpenAIEndpoint } from "../src/agent/config.js";
import type { TEvalSuite } from "../src/eval/dataset.js";
import { shouldOpenReport } from "../src/eval/openReport.js";
import { ReportedEvaluationError, runLocalEvaluation } from "../src/eval/runLocalSuite.js";
import { loadSingleCases, parseEvalCases, type TEvalCase, type TEvalTarget } from "../src/eval/single/cases.js";
import { scoreSelection } from "../src/eval/single/scoring.js";
import { readLaminarConfig } from "../src/laminar.js";
import { SETTINGS_SCHEMA_VERSION } from "../src/settings.js";
import type { IOpenAIConfig } from "../src/types.js";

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

/** 验证执行任务和直接回答两类选择的二元得分 */
function verifySelectionScores(): void {
	for (const category of ["golden", "secondary"] as const) {
		const target: TEvalTarget = { category, expectedTools: ["searchFiles", "applyPatch"] };
		assert.equal(scoreSelection(target, new Set(["applyPatch", "searchFiles"])), 1);
		assert.equal(scoreSelection(target, new Set()), 0);
		assert.equal(scoreSelection(target, new Set(["searchFiles", "unknownTool"])), 0);
	}

	const target: TEvalTarget = { category: "negative", forbiddenTools: ["execCommand"] };
	assert.equal(scoreSelection(target, new Set()), 1);
	assert.equal(scoreSelection(target, new Set(["execCommand"])), 0);
	assert.equal(scoreSelection(target, new Set(["unknownTool"])), 0);
}

void test("scoreSelection 匹配完整工具集合，要求直接回答时不得调用 execCommand", verifySelectionScores);

/** 验证合并后的全部任务标识和执行或说明命令的不同预期 */
function verifyShellCases(): void {
	const cases: TEvalCase[] = loadSingleCases("shell-tools");
	const actions: string[] = [];
	const questions: string[] = [];
	for (const { taskId, data, target } of cases) {
		assert.deepEqual(data.tools, ["listFiles", "readFile", "searchFiles", "applyPatch", "execCommand"]);
		if (target.category === "negative") {
			questions.push(taskId);
		} else {
			actions.push(taskId);
		}
	}

	assert.deepEqual(new Set(actions), new Set([
		"read-package-json", "list-src-directory", "write-hello-file", "delete-backup-file",
		"explore-project-files", "explain-codebase-structure", "install-dependencies", "run-tests",
		"check-git-status", "build-project", "start-dev-server", "configure-project", "search-deprecated-marker",
	]));
	assert.deepEqual(new Set(questions), new Set([
		"answer-capital-question", "tell-programming-joke", "multiply-numbers", "explain-test-command",
		"explain-typescript", "explain-async-await", "compare-let-and-const",
	]));
}

void test("shell-tools 保留原有 taskId 并区分执行 npm test 和说明命令", verifyShellCases);

/** 核对单轮数据的标识和工具声明约束 */
function rejectInvalidCases(): void {
	const [example]: TEvalCase[] = loadSingleCases("shell-tools");
	assert.ok(example);
	assert.throws(parseEvalCases.bind(undefined, [example, example]), /用例 ID 重复/);
	assert.throws(parseEvalCases.bind(undefined, [{ ...example, taskId: " " }]), /taskId/);
	assert.throws(parseEvalCases.bind(undefined, [{
		...example, data: { ...example.data, tools: ["unknownTool"] },
	}]), /tools/);
	assert.throws(parseEvalCases.bind(undefined, [{
		...example, target: { category: "negative", forbiddenTools: ["writeStdin"] },
	}]), /forbiddenTools/);
}

void test("parseEvalCases 拒绝重复或空 taskId 以及未声明的候选和目标工具", rejectInvalidCases);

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
	await assert.rejects(runLocalEvaluation(["shell-tools"], model, {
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
	assert.doesNotMatch(report, /list-src-directory|工具选择正确率/);
	assert.match(report, /尚无已完成的套件/);
	assert.match(terminal, /0\/20/);
	assert.ok(terminal.includes(files[0]));
}

void test("模型请求失败时，runLocalEvaluation 保留首条用例的中止信息并停止执行", stopOnModelFailure);

/**
 * 经由 CLI 路由运行本地评估，在临时目录中检查报告内容与查看器调用
 * @param context 管理模块替身、临时目录和终端输出的测试上下文
 */
async function runCliScenarios(context: TestContext): Promise<void> {
	const directory: string = createReportDirectory(context);
	const home: string = createReportDirectory(context);
	const settings: string = join(home, process.platform === "win32" ? ".nano-cli-agent" : "nano-cli-agent");
	mkdirSync(settings);
	writeFileSync(join(settings, "settings.json"), JSON.stringify({
		schemaVersion: SETTINGS_SCHEMA_VERSION,
		defaultProfile: "fixture-profile",
		providers: { fixture: {
			name: "Fixture", type: "openai-compatible", apiType: "chat-completions",
			baseURL: "http://127.0.0.1:1", apiKey: "test-key",
			models: { "fixture-profile": { id: "test-model", name: "Fixture Model", toolCalling: true } },
		} },
		laminar: { apiKey: "test-project-key" },
	}), "utf8");
	const reports: string[] = [];
	const viewedReports: string[] = [];
	const laminarCalls: TEvalSuite[] = [];
	let terminal: string = "";
	let failModel: boolean = false;
	let failViewer: boolean = false;

	/**
	 * 创建同时支持任务回复和裁判评分的本地模型
	 * @param config 评估与交互入口共用的模型设置
	 */
	function createModel(config: IOpenAIConfig): MockLanguageModelV2 {
		assert.equal(config.modelName, "test-model");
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
		namedExports: { createOpenAIModel: createModel, normalizeOpenAIEndpoint },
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
	const originalProfile: string | undefined = env["USERPROFILE"];
	try {
		// Windows 的 os.homedir 读取原生环境，需在替换 JS 环境对象之前设置
		process.env["USERPROFILE"] = home;
		process.env = {
			...env,
			CI: "true",
			DISPLAY: ":99",
			USERPROFILE: home,
			XDG_CONFIG_HOME: home,
			NCA_PROFILE: "fixture-profile",
		};
		await invoke([], "default");
		assert.equal(process.exitCode, exitCode, terminal);
		assert.equal(reports.length, 1);
		assert.ok(reports[0]);
		const fullReport: string = readFileSync(reports[0], "utf8");
		assert.match(fullReport, /## shell-tools[\s\S]+?## agent-multiturn/);
		assert.doesNotMatch(fullReport, /^## file-tools$/m);
		assert.match(fullReport, /## 汇总/);
		assert.match(fullReport, /工具选择正确率 35\.00%（7\/20）/u);
		assert.match(fullReport, /CLI 模拟最终回复/);
		assert.match(fullReport, /CLI 裁判评语/);
		assert.ok(terminal.includes(relative(process.cwd(), reports[0])));
		assert.match(terminal, /^shell-tools .+20\/20.+完成$/m);
		assert.match(terminal, /^agent-multiturn .+4\/4.+完成.+\.md$/m);
		assert.equal(terminal.trimEnd().split("\n").length, 2, terminal);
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
		assert.deepEqual(laminarCalls, ["shell-tools", "agent-multiturn", "agent-multiturn"]);
		assert.equal(readdirSync(directory).length, 4);
		assert.equal(viewer.mock.callCount(), 3);

		failModel = true;
		terminal = "";
		await invoke(["shell-tools"], "failed");
		assert.equal(process.exitCode, 1);
		assert.equal(readdirSync(directory).length, 5);
		assert.match(terminal, /0\/20/);
		assert.equal(terminal.trimEnd().split("\n").length, 1);
		assert.equal(viewer.mock.callCount(), 3);
		terminal = "";
		await invoke(["file-tools"], "retired-suite");
		assert.match(terminal, /用法：pnpm eval \[shell-tools\|agent-multiturn\]/);
		assert.equal(readdirSync(directory).length, 5);
	} finally {
		process.argv = argv;
		process.env = env;
		if (originalProfile === undefined) {
			delete process.env["USERPROFILE"];
		} else {
			process.env["USERPROFILE"] = originalProfile;
		}

		process.exitCode = exitCode;
	}
}

void test("CLI 默认两套写入一份 Markdown，指定单套独立运行，Laminar 走上报分支", runCliScenarios);

/** 创建总是重复选择 execCommand 的模型，用来验证工具选择去重且没有本地执行 */
function createMockModel(): MockLanguageModelV2 {
	return new MockLanguageModelV2({
		doGenerate: {
			content: [
				{
					type: "tool-call", toolCallId: "first", toolName: "execCommand",
					input: '{"command":"pnpm test","description":"评估候选工具"}',
				},
				{
					type: "tool-call", toolCallId: "second", toolName: "execCommand",
					input: '{"command":"pnpm test","description":"评估候选工具"}',
				},
			],
			finishReason: "tool-calls",
			usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
			warnings: [],
		},
	});
}

/**
 * 核对本地与 Laminar 的单轮评分、汇总结果和失败处理
 * @param context 管理模型和 Laminar 的测试替身
 */
async function compareRoutingScores(context: TestContext): Promise<void> {
	const cases: TEvalCase[] = loadSingleCases("shell-tools");
	const laminarConfig = readLaminarConfig("test-project-key");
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
		assert.equal(options.groupName, "nano-cli-agent-tool-selection-shell-tools");
		assert.equal(options.name, "shell-tools (mock-model)");
		const { scoringVersion, datasetVersion } = options.metadata ?? {};
		assert.equal(scoringVersion, "selection-v3");
		assert.match(String(datasetVersion), /^[a-f0-9]{64}$/);
		assert.deepEqual(options.config, {
			projectApiKey: "test-project-key",
			concurrencyLimit: 1,
			trials: 1,
			instrumentModules: {},
		});

		const { tool_selection_accuracy: evaluator } = options.evaluators;
		assert.ok(typeof evaluator === "function");
		for (const { data, target, metadata } of options.data) {
			const { category } = metadata ?? {};
			assert.equal(category, target?.category);
			const output = await options.executor(data);
			assert.deepEqual(output, ["execCommand"]);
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
	const reportPath: string = await runLocalEvaluation(["shell-tools"], localModel, {
		modelName: "mock-model", reportDirectory: createReportDirectory(context), interactive: false,
	});
	const report: string = readFileSync(reportPath, "utf8");
	assert.equal(localModel.doGenerateCalls.length, cases.length);
	assert.equal(evaluate.mock.callCount(), 0);
	assert.equal(getTracer.mock.callCount(), 0);

	const { runLaminarSuite } = await import("../src/eval/runLaminarSuite.js");
	const laminarModel = createMockModel();
	await runLaminarSuite("shell-tools", laminarModel, runOptions);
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

		assert.equal(selection.trim(), "`execCommand`");
		assert.equal(recordedScore.trim(), score.toFixed(2));
		total += score;
	}

	assert.equal(total, 5);
	assert.match(report, /工具选择正确率 25\.00%（5\/20）/u);
	assert.equal(shutdown.mock.callCount(), 1);

	evaluate.mock.mockImplementationOnce(async () => {
		initialized = true;
		return { ...sdkResult, errorMessage: "test upload failed" };
	});
	await assert.rejects(runLaminarSuite("shell-tools", createMockModel(), runOptions), /test upload failed/);
	assert.equal(shutdown.mock.callCount(), 2);
	assert.equal(initialized, false);
}

void test("Laminar 上报的工具选择正确率与本地一致，并区分 SDK 错误与零分", compareRoutingScores);

/**
 * 验证报告按 UTC+8 跨年命名，同一毫秒启动的多次评估各自保留
 * @param context 管理时钟替身及临时目录的测试上下文
 */
async function keepEveryReport(context: TestContext): Promise<void> {
	const directory: string = createReportDirectory(context);
	context.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 31, 16, 5, 6, 123) });
	context.mock.method(process.stderr, "write", discardProgress);
	/**
	 * 使用不同模型名称区分文件内容
	 * @param modelName 写入该次报告的模型标识
	 */
	function run(modelName: string): Promise<string> {
		return runLocalEvaluation(["shell-tools"], createMockModel(), {
			modelName, reportDirectory: directory, interactive: false,
		});
	}

	const first: string = await run("first-run");
	const before: string = readFileSync(first, "utf8");
	const stem: string = "2027-01-01T00-05-06.123+0800-shell-tools";
	assert.equal(basename(first), `${stem}.md`);
	assert.ok(before.includes("- **开始时间** 2027-01-01T00:05:06.123+08:00\n"));
	const [second, third]: [string, string] = await Promise.all([run("concurrent-a"), run("concurrent-b")]);
	assert.deepEqual(new Set([basename(second), basename(third)]), new Set([`${stem}-1.md`, `${stem}-2.md`]));
	assert.equal(readdirSync(directory).length, 3);
	assert.equal(readFileSync(first, "utf8"), before);
	assert.match(readFileSync(second, "utf8"), /concurrent-a/);
	assert.match(readFileSync(third, "utf8"), /concurrent-b/);
	for (const path of [first, second, third]) {
		assert.ok(isAbsolute(path));
	}
}

void test("runLocalEvaluation 使用 UTC+8 命名和显示开始时间，并区分同一毫秒的报告", keepEveryReport);
