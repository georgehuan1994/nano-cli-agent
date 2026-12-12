import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import type { IOpenAIConfig } from "../../types.js";
import type { ILaunchRequest, IReadFileInput, TReadFileResult } from "../execution/types.js";
import type { ICallReference } from "../modelRequests.js";
import { TURN_REQUEST_LIMIT } from "../turnBudget.js";
import { jobReport, modelStart } from "./eventFixtures.js";
import { SessionEventOrder } from "./events.js";
import type { IPlanProposal } from "./plan.js";
import {
	applyProgress, approvedProgress, type IProgressUpdate, type ITaskProgress, progressDigest, progressSummary,
	progressUpdateSchema,
} from "./progress.js";
import { SessionRecords } from "./recovery.js";
import { SessionRuntime, type TRuntimeEvent } from "./runtime.js";
import { type ISessionJournal, type ISessionWorkspace, readSessionWorkspace, SessionStore } from "./store.js";

const config: IOpenAIConfig = {
	apiKey: "fixture", baseURL: "https://gateway.example.invalid/v1", modelName: "progress", reasoningEffort: "medium",
};
const proposal: IPlanProposal = {
	version: 1, goal: "修改首行", steps: ["修改说明", "核对说明"], acceptance: ["保留原文"],
	workspace: { executionRoot: "fixture" },
};
const first: IProgressUpdate = { taskId: "plan-1", taskStepId: "S1", status: "completed" };
const second: IProgressUpdate = { ...first, taskStepId: "S2" };

/**
 * 提取运行时拒绝本次更新的原因
 * @param result 验证后返回的任务或拒绝原因
 */
function rejection(result: ITaskProgress | string): string {
	assert.ok(typeof result === "string");
	return result;
}

/** 核实依赖、撤销与验收的独立性 */
function dependencyRules(): void {
	const original: ITaskProgress = approvedProgress(proposal);
	assert.deepEqual(original.steps[1]?.dependsOn, ["S1"]);
	assert.match(rejection(applyProgress(original, second)), /前置步骤/u);
	assert.match(rejection(applyProgress(original, { ...first, status: "blocked" })), /reason/u);
	assert.match(rejection(applyProgress(original, { ...first, taskStepId: "S3" })), /没有此实施步骤/u);
	assert.match(rejection(applyProgress(approvedProgress({ ...proposal, version: 2 }), first)), /版本已失效/u);
	assert.equal(progressUpdateSchema.safeParse({ ...first, dependsOn: ["S2"] }).success, false);
	assert.equal(progressUpdateSchema.safeParse({ ...first, checks: ["C1"] }).success, false);
	assert.equal(progressUpdateSchema.safeParse({ ...first, files: ["../elsewhere"] }).success, false);
	const started: ITaskProgress | string = applyProgress(original, first);
	assert.ok(typeof started !== "string");
	const done: ITaskProgress | string = applyProgress(started, second);
	assert.ok(typeof done !== "string");
	assert.equal(done.checks[0]?.status, "unverified");
	assert.match(progressSummary(done), /已完成 2\/2.*未验证 1/u);
	const reopened: ITaskProgress | string = applyProgress(done, { ...first, status: "pending" });
	assert.ok(typeof reopened !== "string");
	assert.equal(reopened.steps[1]?.status, "pending");
	assert.equal(done.steps[1]?.status, "completed");
}

/** 检查无真实调用的进度和旧版本提交均不能进入日志 */
function rejectOrphanReport(): void {
	const order: SessionEventOrder = new SessionEventOrder();
	const call: ICallReference = { stepId: 3, attemptId: 4, index: 0, toolCallId: "report" };
	order.record({ ...modelStart("a", "实施"), approvedPlan: proposal });
	/** 缺少同轮工具记录或已经失效的提交 */
	function submit(): void {
		order.record({ type: "progress.updated", turnId: "a", change: { kind: "report", call, update: first } });
	}

	assert.throws(submit, /缺少匹配/u);
	order.record({ type: "tool.started", turnId: "a", call, tool: "updateProgress", target: "", input: "" });
	submit();
	assert.throws(submit, /缺少匹配/u);
	order.record({ ...modelStart("b", "新目标"), approvedPlan: { ...proposal, version: 2 } });
	assert.throws(submit, /当前实施轮/u);
	/** 尝试重新启用已被新版本替代的目标 */
	function reuse(): void {
		order.record({ ...modelStart("c", "旧目标"), approvedPlan: proposal });
	}

	assert.throws(reuse, /早先批准/u);
}

/** 检查长行尾部编辑和持续截断的文件都不会被视为相同内容 */
async function digestPages(): Promise<void> {
	let tail: string = "原始";
	/**
	 * 返回两页长行，空尾部模拟游标不前进
	 * @param input 读取时从上次中断的列继续
	 */
	function read(input: IReadFileInput): Promise<TReadFileResult> {
		const result: TReadFileResult = input.startColumn === 2 && tail !== ""
			? { status: "ok", path: input.path, lines: [{ line: 1, text: tail }] }
			: { status: "ok", path: input.path, lines: [{ line: 1, text: "头" }], nextLine: 1, nextColumn: 2 };
		return Promise.resolve(result);
	}

	const digest: string | undefined = await progressDigest({ readFile: read }, ["file"]);
	assert.ok(digest !== undefined);
	tail = "变更";
	assert.notEqual(await progressDigest({ readFile: read }, ["file"]), digest);
	tail = "";
	assert.equal(await progressDigest({ readFile: read }, ["file"]), undefined);
}

/** 关联已派发操作，后台作业成功不会推进实施或验收 */
function distinctOperations(): void {
	const records: SessionRecords = new SessionRecords([]);
	const turnId: string = "implement";
	const report: ICallReference = { stepId: 1, attemptId: 1, index: 0, toolCallId: "progress" };
	const call: ICallReference = { stepId: 2, attemptId: 2, index: 0, toolCallId: "verify" };
	const request: ILaunchRequest = {
		workspaceRoot: proposal.workspace.executionRoot, cwd: proposal.workspace.executionRoot, description: "核对说明",
		scope: "workspace", inputMode: "none", action: { kind: "command", command: "verify" },
	};
	records.record({ ...modelStart(turnId, "实施"), approvedPlan: proposal }, "");
	records.record({ type: "tool.started", turnId, call: report, tool: "updateProgress", target: "S1", input: "" }, "");
	records.record({ type: "progress.updated", turnId, change: {
		kind: "report", call: report, update: { ...first, status: "in_progress" },
	} }, "");
	records.record({ type: "tool.finished", turnId, call: report, receipt: { state: "done", output: "已更新" } }, "");
	records.record({ type: "tool.started", turnId, call, tool: "execCommand", target: "verify", input: "" }, "");
	records.record({ type: "operation.started", turnId, operationId: "cmd", call,
		target: { tool: "execCommand", request } }, "");
	records.record({ type: "operation.finished", turnId, operationId: "cmd", result: jobReport(request, "job") }, "");
	records.record({ type: "job.finished", turnId, operationId: "cmd", result: jobReport(request, "job", 0) }, "");
	assert.equal(records.snapshot().turns[0]?.effects.get("cmd")?.taskStepId, "S1");
	assert.equal(records.progress?.steps[0]?.status, "in_progress");
	assert.equal(records.progress.checks[0]?.status, "unverified");
	records.record({ type: "plan.changed", plan: { active: true, revision: 1 } }, "");
	assert.equal(records.progress, undefined);
	assert.equal(records.snapshot().turns[0]?.progress?.taskId, "plan-1");
}

type TReply = string | {
	/** 模拟网关要求调用的工具 */
	readonly name: string;
	/** 模拟调用的参数 */
	readonly input: object;
};

/**
 * 模拟 Chat Completions 流并保留原始请求，校验实际发送的工具和任务上下文
 * @param context 测试结束时还原网关
 * @param replies 脚本安排的每次采样结果
 */
function gateway(context: TestContext, replies: readonly TReply[]): string[] {
	const requests: string[] = [];
	/**
	 * 为一个完整请求提供文本终态或本地调用
	 * @param input SDK 的 HTTP 地址
	 * @param init 完整请求内容
	 */
	async function send(input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> {
		const reply: TReply | undefined = replies[requests.length];
		requests.push(await new Request(input, init).text());
		assert.ok(reply !== undefined);
		const delta: object = typeof reply === "string" ? { role: "assistant", content: reply } : {
			role: "assistant", tool_calls: [{
				index: 0, id: "call" + String(requests.length), type: "function",
				function: { name: reply.name, arguments: JSON.stringify(reply.input) },
			}],
		};
		const chunk: object = { id: "fixture", model: config.modelName, created: 1, choices: [{
			index: 0, delta, finish_reason: typeof reply === "string" ? "stop" : "tool_calls",
		}] };
		return new Response("data: " + JSON.stringify(chunk) + "\n\ndata: [DONE]\n\n", {
			headers: { "Content-Type": "text/event-stream" },
		});
	}

	context.mock.method(globalThis, "fetch", send);
	return requests;
}

/**
 * 覆盖真实计划审批、步骤阻塞后取消、会话恢复、外部修改和分支切换
 * @param context 注册模拟网关和隔离的文件读取
 */
async function resumeProgress(context: TestContext): Promise<void> {
	const root: string = await realpath(await mkdtemp(join(tmpdir(), "nca-progress-")));
	const target: string = join(root, "tracked.txt");
	execFileSync("git", ["init", "--initial-branch=first"], { cwd: root, stdio: "pipe" });
	await writeFile(target, "before\n");
	execFileSync("git", ["add", "tracked.txt"], { cwd: root, stdio: "pipe" });
	execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
		"commit", "-m", "initial"], { cwd: root, stdio: "pipe" });
	execFileSync("git", ["branch", "second"], { cwd: root, stdio: "pipe" });
	const workspace: ISessionWorkspace = await readSessionWorkspace(root);
	const store: SessionStore = new SessionStore(join(root, "state"));
	const journal: ISessionJournal = await store.create(workspace);
	const requests: string[] = gateway(context, [
		"普通问答",
		{ name: "proposePlan", input: { goal: proposal.goal, steps: proposal.steps, acceptance: proposal.acceptance } },
		{ name: "updateProgress", input: second },
		{ name: "updateProgress", input: { ...first, files: ["tracked.txt"] } },
		{ name: "updateProgress", input: { ...second, status: "blocked", reason: "等待确认", next: "核对约束" } },
		"仅说明情况", "确认需要重读", "已切换分支",
	]);
	let runtime: SessionRuntime = new SessionRuntime({ config, workspaceRoot: root, journal });
	/**
	 * 从受控临时文件读取最新内容
	 * @param input 任务报告关联的路径
	 */
	async function read(input: IReadFileInput): Promise<TReadFileResult> {
		assert.equal(input.path, "tracked.txt");
		return { status: "ok", path: target, lines: [{ line: 1, text: await readFile(target, "utf8") }] };
	}

	/**
	 * 在已确认的阻塞事实与下一次请求之间取消
	 * @param event 运行时发出的进度通知
	 */
	function cancel(event: TRuntimeEvent): void {
		if (event.type === "update" && runtime.progress?.steps[1]?.status === "blocked") {
			runtime.cancelTurn();
		}
	}

	try {
		context.mock.method(runtime.execution, "readFile", read);
		await runtime.startTurn("普通问题");
		runtime.enterPlan();
		await runtime.startTurn("先规划");
		runtime.subscribe(cancel);
		await runtime.approvePlan(1);
		assert.doesNotMatch(requests[0] ?? "", /updateProgress/u);
		assert.doesNotMatch(requests[1] ?? "", /updateProgress/u);
		assert.match(requests[2] ?? "", /"name":"updateProgress"/u);
		assert.match(requests[3] ?? "", /尚未完成前置步骤/u);
		assert.equal(requests.length, 5);
		const before: ITaskProgress | undefined = runtime.progress;
		assert.ok(before !== undefined);
		assert.match(progressSummary(before), /已完成 1\/2.*阻塞 S2.*等待确认.*核对约束/u);
		await runtime.close();
		const reopened: ISessionJournal = await store.open(workspace, journal.id);
		runtime = new SessionRuntime({ config, workspaceRoot: root, journal: reopened });
		context.mock.method(runtime.execution, "readFile", read);
		assert.equal(runtime.readOnly, false);
		assert.equal(runtime.recovery.turns.at(-1)?.finish?.status, "cancelled");
		assert.deepEqual(runtime.progress, before);
		assert.equal(requests.length, 5);
		await runtime.startTurn("仅说明，不修改");
		assert.match(requests[5] ?? "", /S2 blocked.*仅说明，不修改/u);
		await writeFile(target, "external\n");
		await runtime.startTurn("继续核对");
		assert.equal(runtime.progress.steps[0]?.status, "blocked");
		assert.equal(runtime.progress.steps[1]?.status, "pending");
		assert.match(requests[6] ?? "", /文件内容已变化/u);
		execFileSync("git", ["switch", "second"], { cwd: root, stdio: "pipe" });
		await runtime.startTurn("工作区变化");
		assert.match(runtime.progress.invalidated ?? "", /Git/u);
		assert.doesNotMatch(requests[7]?.split("\"tools\":")[1] ?? "", /"name":"updateProgress"/u);
		assert.equal(await readFile(target, "utf8"), "external\n");
	} finally {
		await runtime.close();
		await rm(root, { recursive: true, force: true });
	}
}

/**
 * 模型请求耗尽时只保留已经确认的报告，等用户输入后才恢复
 * @param context 安装模拟网关
 */
async function budgetProgress(context: TestContext): Promise<void> {
	const root: string = await realpath(await mkdtemp(join(tmpdir(), "nca-progress-budget-")));
	const replies: TReply[] = [
		{ name: "proposePlan", input: { goal: proposal.goal, steps: proposal.steps, acceptance: proposal.acceptance } },
		{ name: "updateProgress", input: first },
	];
	while (replies.length <= TURN_REQUEST_LIMIT) {
		replies.push({ name: "getCurrentDateTime", input: {} });
	}

	replies.push("继续检查");
	const requests: string[] = gateway(context, replies);
	const runtime: SessionRuntime = new SessionRuntime({ config, workspaceRoot: root });
	try {
		runtime.enterPlan();
		await runtime.startTurn("先规划");
		await runtime.approvePlan(1);
		assert.equal(requests.length, TURN_REQUEST_LIMIT + 1);
		assert.equal(runtime.progress?.steps[0]?.status, "completed");
		await runtime.startTurn("继续");
		assert.match(requests.at(-1) ?? "", /S1 completed.*S2 pending/u);
	} finally {
		await runtime.close();
		await rm(root, { recursive: true, force: true });
	}
}

void test("updateProgress 拒绝过期版本、循环依赖及跳步，撤销后重置后继步骤", dependencyRules);
void test("SessionEventOrder 拒绝孤立、重复及旧轮次的 progress.updated", rejectOrphanReport);
void test("progressDigest 复核长行尾部变化，续读超限时不采用部分内容", digestPages);
void test("SessionRecords 命令成功不推进 taskStepId 和验收，重新规划保留历史", distinctOperations);
void test("SessionRuntime 取消再恢复不重放，HEAD 不变时复核相关文件，切换分支后停用旧进度", resumeProgress);
void test("SessionRuntime 模型预算结束后等待用户继续，保留已完成步骤和下一项", budgetProgress);
