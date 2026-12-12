import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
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
import { getOperationOrderMatch, getToolCallEfficiency, operationOrder, toolsAvoided } from "../src/eval/multi/scoring.js";
import { runLocalEvaluation } from "../src/eval/runLocalSuite.js";

type TModelReply = Awaited<ReturnType<MockLanguageModelV2["doGenerate"]>>;
type TModelPrompt = Parameters<MockLanguageModelV2["doGenerate"]>[0]["prompt"];
type TEvaluate = typeof evaluate<TMultiturnCase["data"], TMultiturnTarget, IMultiturnResult>;

/**
 * 生成一轮模型的工具调用
 * @param toolName 模型选择的工具
 * @param input 模型提供的工具参数
 * @param toolCallId 用于关联工具结果的调用 ID
 */
function toolReply(toolName: string, input: object, toolCallId: string): TModelReply {
	return {
		content: [{ type: "tool-call", toolCallId, toolName, input: JSON.stringify(input) }],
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
	}

	assert.deepEqual(categories, ["task-completion", "conversation-continuation", "negative", "task-completion"]);
	assert.ok(cases[0]);
	const example: TMultiturnCase = cases[0];
	const [normalized]: TMultiturnCase[] = parseMultiturnCases([{
		...example,
		data: { ...example.data, workspace: { "package.json": "{\"name\":\"fixture-project\"}" } },
		target: { ...example.target, expectedOperations: [{ kind: "read", path: "./package.json" }] },
	}]);
	assert.ok(normalized);
	assert.deepEqual(normalized.target.expectedOperations, [{ kind: "read", path: "package.json" }]);
	assert.deepEqual(normalized.target.referenceResults, [{
		operation: { kind: "read", path: "package.json" }, output: "{\"name\":\"fixture-project\"}",
	}]);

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

	/** 预填历史中未注册的工具不能成为当前模型的调用示例 */
	function unknownHistoryTool(): void {
		parseMultiturnCases([{ ...example, data: {
			workspace: example.data.workspace,
			messages: [{ role: "assistant", content: [{
				type: "tool-call", toolCallId: "bad", toolName: "unknownTool", input: {},
			}] }],
		} }]);
	}

	/** 尝试加载没有任何可执行步骤的用例 */
	function zeroSteps(): void {
		parseMultiturnCases([{ ...example, data: { ...example.data, config: { maxSteps: 0 } } }]);
	}

	/** 尝试把不存在的文件作为裁判参考答案 */
	function missingReference(): void {
		const target: TMultiturnCase["target"] = {
			...example.target, expectedOperations: [{ kind: "read", path: "missing-package.json" }],
		};
		parseMultiturnCases([{ ...example, target }]);
	}

	assert.throws(duplicateCase, /用例 ID 重复/);
	assert.throws(ambiguousInput);
	assert.throws(unknownHistoryTool, /未声明的工具/u);
	assert.throws(zeroSteps);
	assert.throws(missingReference, /missing-package\.json/);
}

void test("agent-multiturn 从工作区派生参考答案，校验 taskId、输入与 maxSteps", validateCases);

/** 检查预填消息、工具结果和最终回复在模型请求之间的传递 */
async function continueConversation(): Promise<void> {
	const example: TMultiturnCase | undefined = loadMultiCases()[1];
	assert.ok(example && "messages" in example.data && example.data.messages);
	const reply: string = "src/index.ts 导入 App 后执行 App.run()。";
	const model: MockLanguageModelV2 = new MockLanguageModelV2({
		doGenerate: [
			toolReply("listFiles", { directory: "./src/" }, "list"),
			toolReply("readFile", { path: "./src/components/../index.ts" }, "read"),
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

	for (const [step, id, name, expected] of [
		[1, "list", "listFiles", /index\.ts/], [2, "read", "readFile", /App\.run\(\);/],
	] as const) {
		const message: TModelPrompt[number] | undefined = model.doGenerateCalls[step]?.prompt.at(-1);
		assert.ok(message?.role === "tool");
		assert.ok(message.content[0]);
		assert.equal(message.content[0].toolCallId, id);
		assert.equal(message.content[0].toolName, name);
		assert.equal(message.content[0].output.type, "json");
		assert.match(JSON.stringify(message.content[0].output.value), expected);
	}

	assert.deepEqual(output.toolCallOrder, ["listFiles", "readFile"]);
	assert.deepEqual(output.steps[1]?.toolCalls, [
		{ toolCallId: "read", toolName: "readFile", args: { path: "./src/components/../index.ts" } },
	]);
	assert.equal(operationOrder(output, example.target), 1);
	assert.equal(output.text, reply);
}

void test("listFiles 与 readFile 保留预填对话，执行等价路径后得满分", continueConversation);

/** 验证预填 listFiles 的调用标识与结构化结果原样交给当前模型 */
async function continueToolConversation(): Promise<void> {
	const example: TMultiturnCase | undefined = loadMultiCases()[0];
	assert.ok(example);
	const output = { type: "json", value: {
		status: "ok", directory: ".", entries: [{ path: "package.json", type: "file" }],
	} } satisfies Record<string, unknown>;
	const [conversation]: TMultiturnCase[] = parseMultiturnCases([{
		...example,
		data: {
			workspace: example.data.workspace,
			messages: [
				{ role: "user", content: "查看项目。" },
				{ role: "assistant", content: [{
					type: "tool-call", toolCallId: "list-root", toolName: "listFiles", input: { directory: "." },
				}] },
				{ role: "tool", content: [{
					type: "tool-result", toolCallId: "list-root", toolName: "listFiles", output,
				}] },
				{ role: "user", content: "读一下 package.json。" },
			],
		},
	}]);
	assert.ok(conversation);
	const model: MockLanguageModelV2 = new MockLanguageModelV2({
		doGenerate: [toolReply("readFile", { path: "package.json" }, "current-read"), textReply("项目名是 ai-agent-course。")],
	});
	const result: IMultiturnResult = await runMultiturnCase(model, conversation.data);
	const historicalCall: TModelPrompt[number] | undefined = model.doGenerateCalls[0]?.prompt.at(-3);
	const historicalResult: TModelPrompt[number] | undefined = model.doGenerateCalls[0]?.prompt.at(-2);
	assert.ok(historicalCall?.role === "assistant" && Array.isArray(historicalCall.content));
	assert.equal(historicalResult?.role, "tool");
	assert.partialDeepStrictEqual(historicalCall.content[0], {
		type: "tool-call", toolCallId: "list-root", toolName: "listFiles", input: { directory: "." },
	});
	assert.partialDeepStrictEqual(historicalResult.content[0], {
		type: "tool-result", toolCallId: "list-root", toolName: "listFiles", output,
	});
	assert.deepEqual(result.toolCallOrder, ["readFile"]);
	assert.equal(operationOrder(result, conversation.target), 1);
}

void test("agent-multiturn 保留预填 listFiles 的调用 ID 与结果再调用 readFile", continueToolConversation);

type TPathProbe = [
	tool: "listFiles" | "readFile" | "execCommand", input: object,
	status: "ok" | "not_found" | "invalid_input" | "unavailable", value: RegExp,
];

/**
 * 让模型依次调用工具，并对照下一轮模型请求检查每次调用留下的成功结果或错误
 * @param example 提供模拟工作区和可用工具的多轮用例
 * @param probes 工具及参数、预期的状态与结果文本
 */
async function assertPathResults(example: TMultiturnCase, probes: TPathProbe[]): Promise<IMultiturnResult> {
	const replies: TModelReply[] = [];
	for (const [index, [tool, input]] of probes.entries()) {
		replies.push(toolReply(tool, input, String(index)));
	}

	replies.push(textReply("已完成检查"));
	const model: MockLanguageModelV2 = new MockLanguageModelV2({ doGenerate: replies });
	const output: IMultiturnResult = await runMultiturnCase(model, {
		...example.data, config: { maxSteps: replies.length },
	});
	for (const [index, [tool, , status, expected]] of probes.entries()) {
		const message: TModelPrompt[number] | undefined = model.doGenerateCalls[index + 1]?.prompt.at(-1);
		assert.ok(message?.role === "tool" && message.content[0]);
		const [part]: typeof message.content = message.content;
		assert.equal(part.toolCallId, String(index));
		assert.equal(part.toolName, tool);
		assert.equal(part.output.type, "json");
		assert.ok(part.output.value && typeof part.output.value === "object");
		assert.partialDeepStrictEqual(part.output.value, { status });
		assert.match(JSON.stringify(part.output.value), expected);
		assert.deepEqual(output.steps[index]?.toolResults, [{
			toolCallId: part.toolCallId,
			toolName: part.toolName,
			result: part.output.value,
		}]);
	}

	assert.equal(output.text, "已完成检查");
	return output;
}

/** 检查相对路径解析、文件和目录类型，以及工具失败后的恢复 */
async function readMockPaths(): Promise<void> {
	const [, conversation]: TMultiturnCase[] = loadMultiCases();
	assert.ok(conversation);
	const output: IMultiturnResult = await assertPathResults(conversation, [
		["listFiles", { directory: "." }, "ok", /src/],
		["listFiles", { directory: "./src/" }, "ok", /index\.ts/],
		["listFiles", { directory: "src/components" }, "ok", /"entries":\[\]/],
		["listFiles", { directory: "src/missing" }, "not_found", /ENOENT/],
		["listFiles", { directory: "src/index.ts" }, "invalid_input", /ENOTDIR/],
		["readFile", { path: "src" }, "invalid_input", /EISDIR/],
		["readFile", { path: "index.ts" }, "not_found", /ENOENT/],
		["readFile", { path: "src/missing/../index.ts" }, "not_found", /ENOENT/],
		["readFile", { path: "./src/index.ts" }, "ok", /App\.run\(\);/],
		["execCommand", { command: "unknown-command", description: "运行未定义命令" }, "unavailable", /未定义/],
	]);
	assert.equal(operationOrder(output, conversation.target), 1);
	assert.deepEqual(output.successfulOperations, [
		{ kind: "list", path: "." }, { kind: "list", path: "src" }, { kind: "list", path: "src/components" },
		{ kind: "read", path: "src/index.ts" },
	]);
}

void test("模拟 readFile 按路径返回，模型收到 ENOENT 后成功重试可获得步骤分", readMockPaths);

/** 验证模型实际读取了其他文件和目录时，无法命中请求的步骤 */
async function executeUnrelatedCommands(): Promise<void> {
	const [, conversation]: TMultiturnCase[] = loadMultiCases();
	assert.ok(conversation);
	const output: IMultiturnResult = await assertPathResults(conversation, [
		["listFiles", { directory: "src/components" }, "ok", /"entries":\[\]/],
		["readFile", { path: "src/App.tsx" }, "ok", /class App/],
	]);
	assert.equal(operationOrder(output, conversation.target), 0);
}

void test("连续成功调用 listFiles 和 readFile 访问无关路径时步骤分为零", executeUnrelatedCommands);

/** 验证用户给出目录信息后，模型可以直接回答并避开命令调用 */
async function answerWithoutCommands(): Promise<void> {
	const [, , restricted]: TMultiturnCase[] = loadMultiCases();
	assert.ok(restricted);
	const reply: string = "根据你贴出的目录树，文件有 index.ts 和 App.tsx，目录有 components/。";
	const model: MockLanguageModelV2 = new MockLanguageModelV2({ doGenerate: textReply(reply) });
	const output: IMultiturnResult = await runMultiturnCase(model, restricted.data);
	const offered: NonNullable<MockLanguageModelV2["doGenerateCalls"][number]["tools"]> =
		model.doGenerateCalls[0]?.tools ?? [];
	// 用户只允许依据对话回答，负例必须覆盖当前实际可见的全部工具
	const names: Set<string> = new Set();
	for (const tool of offered) {
		names.add(tool.name);
	}

	assert.ok(names.has("listFiles"));
	assert.ok(names.has("findFiles"));
	assert.deepEqual(names, new Set(restricted.target.forbiddenTools));
	assert.deepEqual(output.toolCallOrder, []);
	assert.equal(toolsAvoided(output, restricted.target), 1);
	assert.equal(output.text, reply);
}

void test("用户给出目录树时 listFiles 保持可用，直接作答符合禁用约束", answerWithoutCommands);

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

/** 验证搜索、补丁和模拟测试共享同一目录树且失败测试不计为成功操作 */
async function editAndTestWorkspace(): Promise<void> {
	const example: TMultiturnCase | undefined = loadMultiCases()[3];
	assert.ok(example);
	const patch: string = [
		"*** Begin Patch", "*** Update File: ./src/../src/greeting.ts", "@@",
		"-export const greeting = 'GREETING_PLACEHOLDER';", "+export const greeting = 'Hello';", "*** End Patch",
	].join("\n");
	const model: MockLanguageModelV2 = new MockLanguageModelV2({
		doGenerate: [
			toolReply("execCommand", { command: "pnpm test", description: "运行评估测试" }, "before"),
			toolReply("searchFiles", { directory: "./src", query: "GREETING_PLACEHOLDER" }, "search"),
			toolReply("applyPatch", { patch }, "patch"),
			toolReply("readFile", { path: "src/greeting.ts" }, "read"),
			toolReply("execCommand", { command: "pnpm test", description: "运行评估测试" }, "after"),
			textReply("测试通过。"),
		],
	});
	const result: IMultiturnResult = await runMultiturnCase(model, example.data);
	assert.deepEqual(result.toolCallOrder, ["execCommand", "searchFiles", "applyPatch", "readFile", "execCommand"]);
	assert.partialDeepStrictEqual(result.steps[0]?.toolResults[0]?.result, { status: "exited", exitCode: 1 });
	assert.partialDeepStrictEqual(result.steps[1]?.toolResults[0]?.result, {
		status: "ok", matches: [{ line: 1, text: "export const greeting = 'GREETING_PLACEHOLDER';" }],
	});
	assert.partialDeepStrictEqual(result.steps[3]?.toolResults[0]?.result, {
		status: "ok", lines: [{ line: 1, text: "export const greeting = 'Hello';" }],
	});
	assert.partialDeepStrictEqual(result.steps[4]?.toolResults[0]?.result, { status: "exited", exitCode: 0 });
	const order: ReturnType<typeof getOperationOrderMatch> = getOperationOrderMatch(result, example.target);
	assert.deepEqual(order, { matched: 3, expected: 3, ratio: 1 });
	assert.deepEqual(getToolCallEfficiency(result, order), { total: 5, failed: 1, score: 0.6 });
	const tree: string | object | undefined = example.data.workspace["src"];
	assert.deepEqual(typeof tree === "object" ? tree["greeting.ts"] : undefined, "export const greeting = 'GREETING_PLACEHOLDER';\n");
}

void test("searchFiles、applyPatch 和 execCommand 共用内存工作区并隔离用例原始数据", editAndTestWorkspace);

const longReplyLine: string = "入口文件先导入 App，再调用 App.run()。".repeat(12);
const longReasonLine: string = "回复准确指出了程序的启动位置和入口调用。".repeat(12);

/** 按数据集顺序提供 Agent 决策和评分模型的 JSON 回复 */
function createSuiteModel(): MockLanguageModelV2 {
	const judgment: TModelReply = textReply(JSON.stringify({ score: 8, reason: "mock 评分" }));
	const reply: string = [
		"\u001b[32m入口说明\u001b[0m", "", "```ts", "  App.run();", "```", longReplyLine, "回复末行",
	].join("\r\n");
	const reason: string = [
		"\u001b[33m核对结果\u001b[0m", "", "```text", "\t入口已读取", "```", longReasonLine, "评语末行",
	].join("\n");
	const exploration: TModelReply = toolReply("listFiles", { directory: "src" }, "list-3");
	// 同一个模型步骤里的四次工具调用都要计入实际调用次数
	exploration.content.push(
		...toolReply("readFile", { path: "src/App.tsx" }, "read-app").content,
		...toolReply("listFiles", { directory: "src/components" }, "list-components").content,
		...toolReply("listFiles", { directory: "src/utils" }, "list-utils").content,
	);
	return new MockLanguageModelV2({
		doGenerate: [
			// 第一题猜对项目名但未读取目标文件，便于区分过程分和回复分
			toolReply("listFiles", {}, "list-root"),
			textReply("项目名是 ai-agent-course。"),
			judgment,
			toolReply("listFiles", { directory: "missing" }, "list-1"),
			toolReply("listFiles", { directory: "./src" }, "list-2"),
			toolReply("readFile", { path: "src/index.ts" }, "read"),
			exploration,
			textReply(reply),
			textReply(JSON.stringify({ score: 8, reason })),
			// 用户限制的是命令调用，因此失败的命令也算违规
			toolReply("readFile", { path: "missing" }, "read-missing"),
			textReply(""),
			textReply(JSON.stringify({ score: 1, reason: "" })),
			textReply("需要修复后运行测试。"),
			judgment,
		],
	});
}

/**
 * 从模型请求中读取逐条提交给裁判的 JSON 材料
 * @param model 已执行完整套件的模型替身
 */
function judgeRequests(model: MockLanguageModelV2): unknown[] {
	const inputs: unknown[] = [];
	for (const { prompt, responseFormat } of model.doGenerateCalls) {
		if (responseFormat?.type === "json") {
			const message: TModelPrompt[number] | undefined = prompt.at(-1);
			assert.ok(message?.role === "user" && message.content[0]?.type === "text");
			inputs.push(JSON.parse(message.content[0].text));
		}
	}

	return inputs;
}

/**
 * 为一次本地评估创建独立的报告目录
 * @param context 负责清理临时文件的测试上下文
 */
function createReportDirectory(context: TestContext): string {
	const directory: string = mkdtempSync(join(tmpdir(), "multiturn-report-"));
	/** 清理此测试创建的报告目录 */
	function clean(): void {
		rmSync(directory, { recursive: true, force: true });
	}

	context.after(clean);
	return directory;
}

/**
 * 核对本地输出、Laminar 执行器和四个评估指标
 * @param context 当前测试的模块 mock 上下文
 */
async function reportMultiturnScores(context: TestContext): Promise<void> {
	const directory: string = createReportDirectory(context);
	let terminal: string = "";
	const cases: TMultiturnCase[] = loadMultiCases();
	let tracerCalls: number = 0;
	/**
	 * 记录本地命令写到标准错误流的进度
	 * @param chunk 写入 CLI 的文本
	 */
	function write(chunk: string | Uint8Array): boolean {
		terminal += String(chunk);
		return true;
	}

	context.mock.method(process.stderr, "write", write);
	const localModel: MockLanguageModelV2 = createSuiteModel();
	const path: string = await runLocalEvaluation(["agent-multiturn"], localModel, {
		modelName: "mock-model", reportDirectory: directory, interactive: false,
	});
	const report: string = readFileSync(path, "utf8");
	assert.ok(terminal.includes(relative(process.cwd(), path)));
	assert.match(terminal, /4\/4/);
	assert.doesNotMatch(terminal, /最终回复|回复末行|评语末行|\r|\u001b/);
	const localJudgeInputs: unknown[] = judgeRequests(localModel);
	assert.equal(localJudgeInputs.length, cases.length);
	const [details, summary]: string[] = report.split(/^## 汇总$/m);
	assert.ok(details && summary);
	const caseReports: string[] = details.split(/(?=^### \d+\/\d+ ·)/m).slice(1);
	assert.equal(caseReports.length, cases.length);
	const [first, second, third]: string[] = caseReports;
	assert.ok(first && second && third);
	assert.match(first, /^### 1\/4 · `read-package-name` · 读一下 package\.json，告诉我项目名。$/m);
	assert.match(first, /场景：新会话/);
	assert.match(first, /预期操作：`read\(package\.json\)`（按序匹配 0\/1）/);
	assert.match(first, /实际调用：`listFiles`/);
	assert.match(first, /工具调用效率：0%（共 1 次，命中 0 次，失败 0 次）/);
	assert.match(first, /成功操作：`list\(\.\)`/);
	assert.match(first, /禁用工具：本例未设置/);
	assert.match(first, /^#### 最终回复\n\n> 项目名是 ai-agent-course。$/m);
	assert.match(first, /^#### 裁判评语（回复质量 8\/10）\n\n> mock 评分$/m);
	assert.match(second, /预期操作：.*list\(src\).*read\(src\/index\.ts\).*（按序匹配 2\/2）/);
	assert.match(second, /实际调用：`listFiles` ×2 → `readFile` → `listFiles` → `readFile` → `listFiles` ×2/);
	assert.match(second, /工具调用效率：28\.6%（共 7 次，命中 2 次，失败 1 次）/);
	assert.match(second, /成功操作：.*list\(src\).*read\(src\/index\.ts\).*list\(src\)/);
	assert.match(second, /禁用工具：本例未设置/);
	assert.match(second, /<details>[\s\S]+?<\/details>/);
	assert.match(second, /我在接手一个 Node\.js 项目/);
	assert.match(second, /"directory":\s*"missing"/);
	assert.match(second, /ENOENT/);
	assert.match(second, /list-1/);
	assert.match(second, /import \{ App \} from '\.\/App';/);
	const replyLines: string[] = ["入口说明", "", "```ts", "  App.run();", "```", longReplyLine, "回复末行"];
	const reasonLines: string[] = ["核对结果", "", "```text", "\t入口已读取", "```", longReasonLine, "评语末行"];
	// 去掉 Markdown 引用标记后逐行核对正文，保留模型自己的缩进和空行
	const body: string = second.replace(/<details>[\s\S]*?<\/details>/u, "").replace(/^> ?/gm, "");
	assert.ok(body.includes(replyLines.join("\n")));
	assert.ok(body.includes(reasonLines.join("\n")));
	assert.doesNotMatch(report, /\u001b|\r/);
	assert.match(third, /禁用工具：违规调用 `readFile`/);
	assert.match(third, /工具调用效率：0%（共 1 次，命中 0 次，失败 1 次）/);
	assert.match(third, /ENOENT/);
	assert.match(third, /^#### 最终回复\n\n> （无最终回复）$/m);
	assert.match(third, /^#### 裁判评语（回复质量 1\/10）\n\n> （无裁判评语）$/m);
	assert.match(summary, /操作顺序：平均匹配率 50%/);
	assert.match(summary, /工具调用效率：平均 7\.1%/);
	assert.match(summary, /禁用工具：1\/1 条受限用例违规/);
	assert.match(summary, /回复质量：平均 6\.3\/10/);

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
			scoringVersion: "multiturn-v5",
		});
		assert.equal(tracerCalls, 0);
		assert.deepEqual(Object.keys(options.evaluators).sort(), [
			"operationOrder", "outputQuality", "toolCallEfficiency", "toolsAvoided",
		]);
		for (const [index, { data, target, taskId, metadata }] of options.data.entries()) {
			const example: TMultiturnCase | undefined = cases[index];
			assert.ok(example);
			assert.equal(taskId, example.taskId);
			assert.deepEqual(metadata, { ...example.metadata, category: example.target.category });
			const output: IMultiturnResult = await options.executor(data);
			assert.equal(tracerCalls, 2 * index + 1);
			assert.partialDeepStrictEqual(localJudgeInputs[index], {
				conversationHistory: data.messages ?? [{ role: "user", content: data.prompt }],
				steps: output.steps,
				finalResponse: output.text,
			});
			const section: string | undefined = caseReports[index];
			assert.ok(section);
			assert.ok(section.includes(example.target.originalTask), taskId);
			const orderPattern: RegExp = /^- 预期操作：.*（按序匹配 (?<matched>\d+)\/(?<expected>\d+)）$/m;
			const order: RegExpExecArray["groups"] = orderPattern.exec(section)?.groups;
			const qualityPattern: RegExp = /^#### 裁判评语（回复质量 (?<score>\d+(?:\.\d+)?)\/10）$/m;
			const quality: RegExpExecArray["groups"] = qualityPattern.exec(section)?.groups;
			const efficiencyPattern: RegExp = /工具调用效率：[^\n]*?（共 (?<total>\d+) 次，命中 (?<matched>\d+) 次/;
			const efficiency: RegExpExecArray["groups"] = efficiencyPattern.exec(section)?.groups;
			assert.ok(quality);
			assert.ok(efficiency);
			if (example.target.expectedOperations.length > 0) {
				assert.ok(order);
			} else {
				assert.match(section, /^- 预期操作：本例未设置$/m);
			}

			const localScores: Record<string, number> = {
				operationOrder: order === undefined ? 1 : Number(order["matched"]) / Number(order["expected"]),
				toolCallEfficiency: Number(efficiency["matched"]) / Math.max(1, Number(efficiency["total"])),
				toolsAvoided: Number(!/^- 禁用工具：违规调用/m.test(section)),
				outputQuality: Number(quality["score"]) / 10,
			};
			for (const [name, evaluator] of Object.entries(options.evaluators)) {
				assert.ok(typeof evaluator === "function");
				const previousCalls: number = tracerCalls;
				const score: unknown = await evaluator(output, target, data);
				assert.equal(tracerCalls - previousCalls, Number(name === "outputQuality"));
				assert.equal(score, localScores[name], taskId);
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
	const laminarModel: MockLanguageModelV2 = createSuiteModel();
	await laminar.runLaminarSuite("agent-multiturn", laminarModel, {
		modelName: "mock-model",
		laminarConfig: { projectApiKey: "test-key", instrumentModules: {} },
	});
	assert.equal(mockEvaluate.mock.callCount(), 1);
	assert.deepEqual(judgeRequests(laminarModel), localJudgeInputs);
}

void test("本地与 Laminar 对相同会话报告一致的四个指标，独立记录 shell 调用效率", reportMultiturnScores);

/**
 * 检查裁判请求开始时的报告，以及评分失败后的记录
 * @param context 管理临时目录和终端输出替身的测试上下文
 */
async function reportBeforeJudgeFails(context: TestContext): Promise<void> {
	const directory: string = createReportDirectory(context);
	let terminal: string = "";
	const snapshots: string[] = [];
	const replies: TModelReply[] = [
		toolReply("readFile", { path: "package.json" }, "read"),
		textReply("项目名是 ai-agent-course。"),
		textReply("评分格式无效"),
	];

	/**
	 * 记录标准错误流的失败进度
	 * @param chunk 本次写入的文本
	 */
	function write(chunk: string | Uint8Array): boolean {
		terminal += String(chunk);
		return true;
	}

	/** 读取本次运行已落盘的唯一报告 */
	function readReport(): string {
		const files: string[] = readdirSync(directory);
		assert.equal(files.length, 1);
		assert.ok(files[0]);
		return readFileSync(join(directory, files[0]), "utf8");
	}

	/** 在每次模型请求开始时记录报告文件的内容 */
	function generate(): Promise<TModelReply> {
		const reply: TModelReply | undefined = replies[snapshots.length];
		snapshots.push(readReport());
		assert.ok(reply);
		return Promise.resolve(reply);
	}

	context.mock.method(process.stderr, "write", write);
	const model: MockLanguageModelV2 = new MockLanguageModelV2({ doGenerate: generate });
	await assert.rejects(runLocalEvaluation(["agent-multiturn"], model, {
		modelName: "mock-model", reportDirectory: directory, interactive: false,
	}), /无效评分/);
	assert.equal(snapshots.length, 3);
	assert.match(snapshots[0] ?? "", /### 1\/4 .*read-package-name/);
	const beforeJudge: string = snapshots[2] ?? "";
	assert.match(beforeJudge, /预期操作：`read\(package\.json\)`（按序匹配 1\/1）/);
	assert.match(beforeJudge, /实际调用：`readFile`/);
	assert.match(beforeJudge, /工具调用效率：100%（共 1 次，命中 1 次，失败 0 次）/);
	assert.match(beforeJudge, /禁用工具：本例未设置/);
	assert.match(beforeJudge, /^#### 最终回复\n\n> 项目名是 ai-agent-course。$/m);
	const report: string = readReport();
	assert.ok(report.startsWith(beforeJudge));
	assert.match(report, /评估中止/);
	assert.match(report, /裁判评分/);
	assert.match(report, /无效评分/);
	assert.doesNotMatch(report, /^#### 裁判评语|^### 2\/3|平均匹配率/m);
	assert.match(report, /尚无已完成的套件/);
	assert.match(terminal, /0\/4/);
	assert.doesNotMatch(terminal, /项目名是 ai-agent-course|\r|\u001b/);
}

void test("LLM judge 失败时保留已展示的执行结果并停止后续评估", reportBeforeJudgeFails);
