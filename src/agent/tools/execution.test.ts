import assert from "node:assert/strict";
import test from "node:test";

import { asSchema, type Schema, type ToolCallOptions, type ToolSet } from "ai";

import { evaluationTools } from "../../eval/single/tools.js";
import { type HistoryTurn, SessionHistory } from "../context/sessionHistory.js";
import type { IExecCommandInput, IExecutionCallContext, TExecutionResult } from "../execution/types.js";
import { progressUpdateSchema } from "../sessions/progress.js";
import { toolCatalog, toolGuidance, toolOutcome } from "./catalog.js";
import { modelTools } from "./dispatch.js";
import { createExecutionTools, type TExecutionToolSession } from "./execution.js";
import { createPlanTools } from "./plan.js";
import { createTools } from "./registry.js";
import { createWebSearchTool, type IWebSearchTool } from "./webSearch.js";

/** 测试中禁止调用无关的会话方法 */
function unexpectedCall(): never {
	throw new Error("测试调用了无关的会话方法");
}

/**
 * 创建用于校验工具边界的假执行会话
 * @param available 是否已配置可用的本地后端
 * @param methods 测试需要观察的会话方法
 */
function createFixture(available: boolean, methods: Partial<TExecutionToolSession> = {}): TExecutionToolSession {
	return {
		available,
		gitWorkspace: process.cwd(),
		findFiles: unexpectedCall,
		execCommand: unexpectedCall,
		writeStdin: unexpectedCall,
		listExecutions: unexpectedCall,
		stopExecution: unexpectedCall,
		runCode: unexpectedCall,
		listFiles: unexpectedCall,
		readFile: unexpectedCall,
		searchFiles: unexpectedCall,
		applyPatch: unexpectedCall,
		...methods,
	};
}

/** 确认执行会话可用时才向模型提供本地工具 */
function registerAvailableSession(): void {
	const legacy: ToolSet = createTools(undefined);
	const unavailable: ToolSet = createTools(undefined, undefined, undefined, createFixture(false));
	const available: ToolSet = createTools(undefined, undefined, undefined, createFixture(true));
	assert.deepEqual(Object.keys(legacy), ["getCurrentDateTime"]);
	assert.deepEqual(Object.keys(unavailable), Object.keys(legacy));
	assert.deepEqual(Object.keys(available), [
		...Object.keys(legacy), "readGit", "execCommand", "writeStdin", "listExecutions", "stopExecution", "runCode",
		"listFiles", "findFiles", "readFile", "searchFiles", "applyPatch",
	]);
}

/** 确认 shell 文本不被改写，等待与超时使用各自的范围 */
function validateCommandInput(): void {
	const tools: ReturnType<typeof createExecutionTools> = createExecutionTools(createFixture(true));
	const sdkSchema: Schema<IExecCommandInput> = asSchema(tools.execCommand.inputSchema);
	assert.deepEqual(sdkSchema.jsonSchema.required, ["command", "description"]);
	assert.equal(sdkSchema.jsonSchema.additionalProperties, false);
	const input: IExecCommandInput = {
		command: "  Write-Output 'a'\nWrite-Output 'b'  ", description: "输出两行文本",
		yieldTimeMs: 0, timeoutMs: 2 ** 32, inputMode: "pipe",
	};
	assert.deepEqual(tools.execCommand.inputSchema.parse(input), input);
	assert.equal(tools.execCommand.inputSchema.safeParse({ ...input, yieldTimeMs: 10_000 }).success, true);
	assert.equal(tools.execCommand.inputSchema.safeParse({ ...input, yieldTimeMs: 10_001 }).success, false);
	assert.equal(tools.execCommand.inputSchema.safeParse({ ...input, timeoutMs: 0 }).success, false);
	assert.equal(tools.execCommand.inputSchema.safeParse({ ...input, timeoutMs: 1.5 }).success, false);
	assert.equal(tools.execCommand.inputSchema.safeParse({ ...input, command: " \n " }).success, false);
	assert.equal(tools.execCommand.inputSchema.safeParse({ ...input, description: "" }).success, false);
	assert.equal(tools.execCommand.inputSchema.safeParse({ ...input, inputMode: "shell" }).success, false);
	assert.equal(tools.execCommand.inputSchema.safeParse({ ...input, approved: true }).success, false);
	assert.equal(tools.runCode.inputSchema.safeParse({ language: "javascript", source: "", description: "空脚本" }).success,
		true);
	assert.equal(tools.runCode.inputSchema.safeParse({ language: "ruby", source: "1", description: "运行脚本" }).success,
		false);
}

/** 确认读取作业和文件的分页边界，保持输入和补丁字节 */
function validateReadingAndWriting(): void {
	const tools: ReturnType<typeof createExecutionTools> = createExecutionTools(createFixture(true));
	assert.deepEqual(tools.writeStdin.inputSchema.parse({ sessionId: "job-1" }), { sessionId: "job-1" });
	assert.deepEqual(tools.writeStdin.inputSchema.parse({ sessionId: "job-1", chars: " \r\n", waitMs: 10_000 }), {
		sessionId: "job-1", chars: " \r\n", waitMs: 10_000,
	});
	assert.equal(tools.writeStdin.inputSchema.safeParse({ sessionId: "job-1", cursor: -1 }).success, false);
	assert.equal(tools.writeStdin.inputSchema.safeParse({ sessionId: "job-1", waitMs: 10_001 }).success, false);
	assert.equal(tools.stopExecution.inputSchema.safeParse({ sessionId: " " }).success, false);
	assert.equal(tools.listExecutions.inputSchema.safeParse({ sessionId: "job-1" }).success, false);
	assert.deepEqual(tools.listFiles.inputSchema.parse({}), {});
	assert.equal(tools.listFiles.inputSchema.safeParse({ directory: "a\u0000b" }).success, false);
	assert.equal(tools.listFiles.inputSchema.safeParse({ limit: 101 }).success, false);
	assert.equal(tools.findFiles.inputSchema.safeParse({ glob: "", limit: 1 }).success, false);
	assert.equal(tools.searchFiles.inputSchema.safeParse({ query: "x", contextLines: 6 }).success, false);
	assert.equal(tools.searchFiles.inputSchema.safeParse({ query: "x", mode: "regex" }).success, false);
	assert.equal(tools.readFile.inputSchema.safeParse({ path: "文档.md", startColumn: 0 }).success, false);
	assert.equal(tools.readFile.inputSchema.safeParse({ path: "文档.md", startLine: 0 }).success, false);
	assert.equal(tools.readFile.inputSchema.safeParse({ path: "文档.md", maxLines: 201 }).success, false);
	assert.deepEqual(tools.searchFiles.inputSchema.parse({ query: " [*] " }), { query: " [*] " });
	assert.deepEqual(tools.searchFiles.inputSchema.parse({ query: "  " }), { query: "  " });
	assert.equal(tools.searchFiles.inputSchema.safeParse({ query: "" }).success, false);
	assert.equal(tools.searchFiles.inputSchema.safeParse({ query: "x", limit: 101 }).success, false);
	const patch: string = "*** Begin Patch\r\n*** Update File: a.txt\r\n+内容\r\n*** End Patch\r\n";
	assert.deepEqual(tools.applyPatch.inputSchema.parse({ patch }), { patch });
	assert.equal(tools.applyPatch.inputSchema.safeParse({ patch: "\n" }).success, false);
}

/** 确认转发原命令、轮次取消信号及工具调用标识，并保留会话返回值 */
async function forwardCall(): Promise<void> {
	const input: IExecCommandInput = { command: " echo a \n", description: "运行示例" };
	const options: ToolCallOptions = { toolCallId: "tool-42", abortSignal: new AbortController().signal, messages: [] };
	const expected: TExecutionResult = { status: "unavailable", message: "假后端不支持本次命令" };
	/**
	 * 验证调用由 SDK 转交给会话的参数和上下文
	 * @param actual 本次接收的命令参数
	 * @param context SDK 调用标识和取消信号
	 */
	function execute(actual: IExecCommandInput, context?: IExecutionCallContext): Promise<TExecutionResult> {
		assert.deepEqual(actual, input);
		assert.ok(context);
		assert.equal(context.toolCallId, options.toolCallId);
		assert.equal(context.abortSignal, options.abortSignal);
		return Promise.resolve(expected);
	}

	const session: TExecutionToolSession = createFixture(true, { execCommand: execute });
	const tools: ReturnType<typeof createExecutionTools> = createExecutionTools(session);
	assert.deepEqual(await tools.execCommand.execute(input, options), expected);
}

/** 用相同的历史、后端和搜索开关核对交互、规划、模型声明和评估的工具矩阵 */
function verifyModes(): void {
	const turn: HistoryTurn = new SessionHistory().begin("检查");
	const session: TExecutionToolSession = createFixture(true);
	const plan: ToolSet = createPlanTools(process.cwd()).tools;
	const web: IWebSearchTool | undefined = createWebSearchTool({
		apiKey: "fixture", provider: "openai", modelName: "fixture", baseURL: "https://offline.invalid", webSearch: true,
	});
	assert.ok(web);
	const all: ToolSet = createTools(web, turn, undefined, session);
	assert.equal(Object.keys(all).length, 15);
	assert.equal(Object.keys(createTools(undefined, turn, undefined, session)).length, 14);
	assert.equal(Object.keys(createTools(web, turn)).length, 4);
	assert.equal(Object.keys(createTools(undefined, turn)).length, 3);
	const planning: ToolSet = createTools(web, turn, undefined, session, plan);
	assert.deepEqual(Object.keys(planning), [
		"searchHistory", "readHistoryItem", "askUser", "proposePlan", "readGit",
		"listFiles", "findFiles", "readFile", "searchFiles",
	]);
	assert.equal(Object.keys(createTools(web, turn, undefined, createFixture(false), plan)).length, 5);
	assert.equal(toolCatalog.size, 18);
	const progress: ToolSet = { updateProgress: { inputSchema: progressUpdateSchema } };
	const approved: ToolSet = createTools(web, turn, undefined, session, undefined, progress);
	assert.ok(approved["updateProgress"]);
	assert.equal(all["updateProgress"], undefined);
	assert.equal(createTools(web, turn, undefined, session, plan, progress)["updateProgress"], undefined);
	assert.equal(all["readGit"]?.inputSchema, planning["readGit"]?.inputSchema);
	assert.deepEqual(new Set([...Object.keys(approved), ...Object.keys(planning)]), new Set(toolCatalog.keys()));
	assert.doesNotMatch(toolGuidance(planning), /applyPatch|execCommand|webSearch/u);
	assert.match(toolGuidance(planning), /readGit/u);
	const declarations: ToolSet = modelTools(all);
	assert.deepEqual(Object.keys(declarations), Object.keys(all));
	for (const [name, definition] of Object.entries(evaluationTools)) {
		if (name !== "runCommand") {
			assert.equal(declarations[name]?.inputSchema, definition.inputSchema);
			assert.equal(declarations[name].description, definition.description);
			assert.equal(declarations[name].execute, undefined);
		}
	}

	/** 拒绝由 Plan 提供方覆盖真实执行工具 */
	function override(): void {
		createTools(web, turn, undefined, session, { ...plan, ...createExecutionTools(session) });
	}

	assert.throws(override, /冲突/u);
}

/** Git 无法查询、空变更和未知输出应有不同的结局 */
function interpretEvidence(): void {
	for (const status of ["unavailable", "not_found"]) {
		assert.deepEqual(toolOutcome("readGit", { status }), { status: "失败" });
	}

	assert.deepEqual(toolOutcome("readGit", { changes: [] }), { status: "已完成", readOnly: true });
	assert.deepEqual(toolOutcome("readGit", {}), { status: "待核实" });
	assert.deepEqual(toolOutcome("readFile", { status: "binary" }), { status: "已完成" });
	assert.deepEqual(toolOutcome("unknown", { status: "ok" }), { status: "待核实" });
	assert.deepEqual(toolOutcome("execCommand", { status: "running" }), { status: "已启动" });
	assert.deepEqual(toolOutcome("execCommand", { status: "exited", exitCode: 1 }), { status: "失败", exitCode: 1 });
}

void test("createTools 仅在 executionSession 可用时注册本地文件和 Git 工具", registerAvailableSession);
void test("toolCatalog 保持实施、Plan、模型和 eval 的模式与 schema 一致", verifyModes);
void test("toolOutcome 区分 readGit 不可用、空结果、未知与作业结算", interpretEvidence);
void test("execCommand 与 runCode 保留原始命令并校验等待、超时和输入模式", validateCommandInput);
void test("writeStdin 与文件工具校验分页参数并保留字面量和补丁内容", validateReadingAndWriting);
void test("execCommand 把 SDK 调用标识和 AbortSignal 转交给执行会话", forwardCall);
