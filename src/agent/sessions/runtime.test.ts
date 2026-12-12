import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import type { IOpenAIConfig } from "../../types.js";
import type { IHostApproval, THostApprover } from "../execution/session.js";
import type {
	IExecutionBackend, ILaunchRequest, IResolvePathRequest, TApplyPatchResult, TBackendExit, TBackendStart,
	TOutputChannel, TPreparedPatch, TResolvedPath, TWriteScope,
} from "../execution/types.js";
import type { ICallReference, ICallSummary } from "../modelRequests.js";
import { TURN_REQUEST_LIMIT } from "../turnBudget.js";
import { jobReport, modelFinish, modelStart } from "./eventFixtures.js";
import { SESSION_FORMAT_VERSION } from "./events.js";
import type { IPlanQuestion, IPlanState } from "./plan.js";
import { SessionRuntime, type TRuntimeEvent } from "./runtime.js";
import {
	type ISessionEvent, type ISessionJournal, type ISessionWorkspace, readSessionWorkspace, SessionStore,
	type TSessionEventData,
} from "./store.js";

const config: IOpenAIConfig = {
	apiKey: "fixture-token", baseURL: "https://gateway.example.invalid/v1", modelName: "runtime-fixture",
	reasoningEffort: "medium",
};
const patchText: string = "*** Begin Patch\n*** Update File: tracked.txt\n@@\n-before\n+after\n*** End Patch";
type TEffectEvent = Extract<TRuntimeEvent, { type: "effect" }>;

interface ITestGate {
	/** 由测试明确发出的异步通知 */
	readonly promise: Promise<void>;
	/** 发出通知并允许模拟后端继续 */
	readonly release: () => void;
}

interface IRuntimeFixture {
	/** 在重开会话时提供同一组本地能力 */
	readonly backend: IExecutionBackend;
	/** 使用真实调度器和测试后端的运行时 */
	readonly runtime: SessionRuntime;
	/** 实际被写入的临时文件 */
	readonly target: string;
	/** 发给模拟网关的原始请求 */
	readonly requests: readonly Request[];
	/** 所有尝试追加的事件类型，包括注入失败的事实 */
	readonly attempts: readonly TSessionEventData["type"][];
	/** 来自可信执行边界的实时进度和结果 */
	readonly effects: readonly TEffectEvent[];
	/** 已成功持久化的日志视图 */
	readonly journal: ISessionJournal;
	/** 等待实际文件写入完成 */
	readonly wrote: Promise<void>;
}

/** 拒绝超出夹具的本地执行调用 */
function unexpectedBackend(): never {
	return assert.fail("本用例只允许结构化补丁");
}

/** 创建由测试推进的同步点 */
function createGate(): ITestGate {
	let release: () => void = unexpectedBackend;

	/**
	 * 取得测试可以显式调用的完成回调
	 * @param resolve 通知等待方继续的回调
	 */
	function capture(resolve: () => void): void {
		release = resolve;
	}

	const promise: Promise<void> = new Promise(capture);
	return { promise, release };
}

/**
 * 用 Chat Completions SSE 提供预定义的模型增量
 * @param delta 工具调用或助手文本
 * @param reason 当前模拟响应终止的原因
 */
function sse(delta: object, reason: string): Response {
	const chunk: object = {
		id: "fixture", model: config.modelName, created: 1, choices: [{ index: 0, delta, finish_reason: reason }],
	};
	return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
		headers: { "Content-Type": "text/event-stream" },
	});
}

/**
 * 经真实 SDK 派发补丁，在可信写入前后分别注入日志故障
 * @param context 安装模拟网关并清理临时工作区
 * @param failOn 触发磁盘写入错误的事件类型
 * @param holdResult 在实际文件写入和报告结果之间暂停
 * @param exhaustRequests 首次补丁后继续返回工具调用，直到轮次预算耗尽
 * @param interruptAfterPatch 补丁落盘后中断第二步生成
 */
async function runtimeFixture(
	context: TestContext, failOn?: TSessionEventData["type"], holdResult?: Promise<void>,
	exhaustRequests: boolean = false, interruptAfterPatch: boolean = false,
): Promise<IRuntimeFixture> {
	const root: string = await realpath(await mkdtemp(join(tmpdir(), "nca-runtime-test-")));
	const target: string = join(root, "tracked.txt");
	await writeFile(target, "before\n");
	const id: string = "test-session";
	const saved: ISessionEvent[] = [];
	const attempts: TSessionEventData["type"][] = [];
	const requests: Request[] = [];
	const effects: TEffectEvent[] = [];
	const wrote: ITestGate = createGate();

	/**
	 * 写入日志或模拟磁盘返回错误
	 * @param data 本次尝试写入的事实
	 */
	function append(data: TSessionEventData): ISessionEvent {
		attempts.push(data.type);
		if (data.type === failOn) {
			throw new Error("模拟磁盘写入失败");
		}

		const event: ISessionEvent = { version: SESSION_FORMAT_VERSION,
			sessionId: id, seq: saved.length + 1, at: new Date().toISOString(), data };
		saved.push(event);
		return event;
	}

	/** 模拟测试句柄关闭 */
	function closeJournal(): Promise<void> {
		return Promise.resolve();
	}

	/**
	 * 写入临时文件，取消后仍报告已发生的部分补丁
	 * @param scope 实际获准的写入范围
	 * @param signal 模型轮次绑定的取消信号
	 */
	async function apply(scope: TWriteScope, signal: AbortSignal): Promise<TApplyPatchResult> {
		assert.equal(scope, "workspace");
		assert.equal(saved.at(-1)?.data.type, "operation.started");
		await writeFile(target, "after\n");
		wrote.release();
		await holdResult;
		return signal.aborted
			? { status: "conflict", applied: [target], conflicts: [{ path: target, message: "收到取消" }] }
			: { status: "applied", applied: [target], conflicts: [] };
	}

	/**
	 * 预检固定的补丁和路径，写入由 apply 完成
	 * @param executionRoot 当前工具取得的工作区
	 * @param patch SDK 解码后的模型参数
	 */
	function preparePatch(executionRoot: string, patch: string): Promise<TPreparedPatch> {
		assert.equal(executionRoot, root);
		assert.equal(patch, patchText);
		return Promise.resolve({ status: "prepared", paths: [target], apply });
	}

	/**
	 * 第一步发出补丁请求，需要测预算时再发本地只读工具调用
	 * @param input SDK 传入的网关目标
	 * @param init 当前模型步骤的参数
	 */
	function mockFetch(input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> {
		const request: Request = new Request(input, init);
		assert.equal(request.url, `${config.baseURL}/chat/completions`);
		requests.push(request);
		if (interruptAfterPatch && requests.length === 2) {
			return Promise.resolve(sse({ role: "assistant", content: "不能提交的残片" }, "length"));
		}

		if (exhaustRequests && requests.length > 1 && requests.length <= TURN_REQUEST_LIMIT) {
			return Promise.resolve(sse({ role: "assistant", tool_calls: [{
				index: 0, id: `time-${String(requests.length)}`, type: "function",
				function: { name: "getCurrentDateTime", arguments: "{}" },
			}] }, "tool_calls"));
		}

		return Promise.resolve(requests.length === 1 ? sse({ role: "assistant", tool_calls: [{
			index: 0, id: "patch-call", type: "function",
			function: { name: "applyPatch", arguments: JSON.stringify({ patch: patchText }) },
		}] }, "tool_calls") : sse({ role: "assistant", content: "现场已确认" }, "stop"));
	}

	/**
	 * 收集可信执行事件，供测试检查意图和已确认的现场
	 * @param event 运行时发布的单个事件
	 */
	function observe(event: TRuntimeEvent): void {
		if (event.type === "effect") {
			effects.push(event);
		}
	}

	const backend: IExecutionBackend = {
		commands: { start: unexpectedBackend }, resolvePath: unexpectedBackend,
		files: { listFiles: unexpectedBackend, readFile: unexpectedBackend, searchFiles: unexpectedBackend, preparePatch },
	};
	context.mock.method(globalThis, "fetch", mockFetch);
	append({ type: "session.created", workspace: { executionRoot: root } });
	const journal: ISessionJournal = { id, events: saved, append, close: closeJournal };
	const runtime: SessionRuntime = new SessionRuntime({ config, workspaceRoot: root, journal, backend });
	runtime.subscribe(observe);

	/** 清理运行时及唯一临时目录 */
	async function cleanup(): Promise<void> {
		await runtime.close();
		await rm(root, { recursive: true, force: true });
	}

	context.after(cleanup);
	return { runtime, target, requests, attempts, effects, journal, wrote: wrote.promise, backend };
}

/**
 * 用户输入只在已经持久化后才可提交给网关
 * @param context 隔离本次运行的夹具
 */
async function rejectTurnBeforeModel(context: TestContext): Promise<void> {
	const fixture: IRuntimeFixture = await runtimeFixture(context, "turn.started");
	await fixture.runtime.startTurn("请改文件");
	assert.deepEqual(fixture.attempts, ["session.created", "turn.started"]);
	assert.equal(fixture.requests.length, 0);
	assert.equal(fixture.runtime.readOnly, true);
	assert.match(fixture.runtime.notice ?? "", /模拟磁盘写入失败/u);
}

/**
 * 意图日志失败时，即使模型已请求工具也不能派发写入
 * @param context 隔离本次运行的夹具
 */
async function rejectDispatchBeforeWrite(context: TestContext): Promise<void> {
	const fixture: IRuntimeFixture = await runtimeFixture(context, "operation.started");
	await fixture.runtime.startTurn("请改文件");
	assert.deepEqual(fixture.attempts, ["session.created", "turn.started", "tool.started", "operation.started"]);
	assert.equal(fixture.requests.length, 1);
	assert.deepEqual(fixture.effects, []);
	assert.equal(await readFile(fixture.target, "utf8"), "before\n");
	assert.equal(fixture.runtime.readOnly, true);
}

/**
 * 写入结算失败后推送实际结果，阻断重复提交的下一轮
 * @param context 隔离本次运行的夹具
 */
async function retainAppliedAfterLogFailure(context: TestContext): Promise<void> {
	const fixture: IRuntimeFixture = await runtimeFixture(context, "operation.finished");
	await fixture.runtime.startTurn("请改文件");
	assert.equal(await readFile(fixture.target, "utf8"), "after\n");
	assert.equal(fixture.runtime.readOnly, true);
	assert.match(fixture.runtime.notice ?? "", /请核对已经执行/u);
	assert.equal(fixture.effects.length, 2);
	assert.equal(fixture.effects.at(-1)?.toolCallId, "patch-call");
	assert.deepEqual(fixture.effects.at(-1)?.result, { status: "applied", applied: [fixture.target], conflicts: [] });
	assert.equal(fixture.journal.events.at(-1)?.data.type, "operation.started");
	await fixture.runtime.startTurn("重复提交文件改动");
	assert.equal(fixture.requests.length, 1);
	assert.deepEqual(fixture.attempts, [
		"session.created", "turn.started", "tool.started", "operation.started", "operation.finished",
	]);
}

/**
 * 取消后保留已经写入的补丁并在明确发送时提供续接信息
 * @param context 隔离中断与恢复使用的模型和文件
 */
async function retainLateCancellationResult(context: TestContext): Promise<void> {
	const hold: ITestGate = createGate();
	const fixture: IRuntimeFixture = await runtimeFixture(context, undefined, hold.promise);
	const running: Promise<void> = fixture.runtime.startTurn("先改文件再报告");
	try {
		await fixture.wrote;
		fixture.runtime.cancelTurn();
	} finally {
		hold.release();
		await running;
		await fixture.runtime.close();
	}

	assert.deepEqual(fixture.effects.at(-1)?.result, {
		status: "conflict", applied: [fixture.target], conflicts: [{ path: fixture.target, message: "收到取消" }],
	});
	assert.equal(await readFile(fixture.target, "utf8"), "after\n");
	const resumed: SessionRuntime = new SessionRuntime({
		config, workspaceRoot: fixture.runtime.execution.workspaceRoot, journal: fixture.journal,
	});
	try {
		assert.equal(resumed.recovery.turns[0]?.finish?.status, "cancelled");
		assert.equal(fixture.requests.length, 1);
		await resumed.startTurn("核对现场");
		const body: string | undefined = await fixture.requests[1]?.text();
		assert.match(body ?? "", /先改文件再报告.*applyPatch.*已记录结果.*conflict.*核对现场/u);
		assert.equal(fixture.effects.length, 2);
	} finally {
		await resumed.close();
	}
}

/**
 * 比较失败后直接继续和从相同日志前缀重建的下一条出站消息
 * @param context 使用真实临时文件，拦截所有模型请求
 */
async function compareRecovery(context: TestContext): Promise<void> {
	const fixture: IRuntimeFixture = await runtimeFixture(context, undefined, undefined, false, true);
	await fixture.runtime.startTurn("只改一次文件");
	const failed: TSessionEventData | undefined = fixture.journal.events.at(-1)?.data;
	assert.equal(failed?.type, "turn.finished");
	assert.equal(failed.status, "failed");
	assert.equal(failed.history, undefined);
	assert.equal(failed.attempts?.length, 2);
	assert.partialDeepStrictEqual(failed.attempts[0], {
		stepId: 1, attemptId: 1, calls: [{ toolCallId: "patch-call", toolName: "applyPatch", outcome: "returned" }],
	});
	assert.equal(failed.attempts[1]?.finishReason, "length");
	assert.equal(fixture.journal.events[2]?.data.type, "tool.started");
	const intent: TSessionEventData | undefined = fixture.journal.events[3]?.data;
	assert.equal(intent?.type, "operation.started");
	assert.deepEqual(intent.call, { stepId: 1, attemptId: 1, index: 0, toolCallId: "patch-call" });
	const prefix: ISessionEvent[] = [...fixture.journal.events];
	await fixture.runtime.startTurn("核对现场");
	await fixture.runtime.close();
	const resumed: SessionRuntime = new SessionRuntime({
		config, workspaceRoot: fixture.runtime.execution.workspaceRoot, backend: fixture.backend,
		journal: { ...fixture.journal, events: prefix },
	});
	try {
		await resumed.startTurn("核对现场");
		assert.equal(fixture.requests.length, 4);
		const warm: string = await fixture.requests[2]?.text() ?? "";
		const cold: string = await fixture.requests[3]?.text() ?? "";
		assert.match(warm, /只改一次文件.*applyPatch.*已记录结果.*applied.*核对现场/u);
		assert.doesNotMatch(warm, /不能提交的残片/u);
		assert.deepEqual((JSON.parse(warm) as { messages: unknown }).messages,
			(JSON.parse(cold) as { messages: unknown }).messages);
		assert.equal(fixture.effects.length, 2);
		assert.equal(await readFile(fixture.target, "utf8"), "after\n");
	} finally {
		await resumed.close();
	}
}

/**
 * 保存耗尽状态和已确认的补丁，恢复后等待用户发出新的请求
 * @param context 隔离补丁、运行日志及网关请求的测试上下文
 */
async function resumeAfterRequestLimit(context: TestContext): Promise<void> {
	const fixture: IRuntimeFixture = await runtimeFixture(context, undefined, undefined, true);
	await fixture.runtime.startTurn("先修改文件，再持续检查");
	const stopped: TSessionEventData | undefined = fixture.journal.events.at(-1)?.data;
	assert.equal(stopped?.type, "turn.finished");
	assert.equal(stopped.status, "failed");
	assert.equal(stopped.budget?.reason, "request_limit");
	assert.equal(stopped.budget.requests, TURN_REQUEST_LIMIT);
	assert.equal(stopped.budget.approvalWaitMs, 0);
	assert.equal(fixture.requests.length, TURN_REQUEST_LIMIT);
	await fixture.runtime.close();

	const resumed: SessionRuntime = new SessionRuntime({
		config, workspaceRoot: fixture.runtime.execution.workspaceRoot, journal: fixture.journal,
	});
	try {
		assert.equal(resumed.recovery.turns[0]?.finish?.budget?.reason, "request_limit");
		assert.equal(fixture.requests.length, TURN_REQUEST_LIMIT);
		await resumed.startTurn("继续核对现场");
		const body: string | undefined = await fixture.requests[TURN_REQUEST_LIMIT]?.text();
		assert.match(body ?? "", /先修改文件，再持续检查.*applyPatch.*已记录结果.*继续核对现场/u);
		const finished: TSessionEventData | undefined = fixture.journal.events.at(-1)?.data;
		assert.equal(finished?.type, "turn.finished");
		assert.equal(finished.status, "completed");
		assert.equal(finished.budget?.requests, 1);
		assert.equal(finished.budget.reason, undefined);
		assert.equal(fixture.effects.length, 2);
		assert.equal(await readFile(fixture.target, "utf8"), "after\n");
	} finally {
		await resumed.close();
	}
}

/**
 * 确认重新验证不发模型请求，按当前宿主权限决定执行并单独记录证据
 * @param context 隔离会话记录和执行后端的测试上下文
 */
async function rerunWithFreshApproval(context: TestContext): Promise<void> {
	const fixture: IRuntimeFixture = await runtimeFixture(context);
	const root: string = fixture.runtime.execution.workspaceRoot;
	const source = { turnId: "original-turn", operationId: "original-command" } satisfies
		Parameters<SessionRuntime["rerunVerification"]>[0];
	const original: ILaunchRequest = {
		workspaceRoot: root, cwd: root, scope: "host", inputMode: "none", description: "核对测试状态",
		action: { kind: "command", command: "echo verified" },
	};
	const workspaceSource: typeof source = { ...source, operationId: "workspace-command" };
	const workspaceRequest: ILaunchRequest = { ...original, scope: "workspace" };
	fixture.journal.append(modelStart(source.turnId, "核对测试状态"));
	const calls: ICallSummary[] = [];
	for (const [index, request] of [original, workspaceRequest].entries()) {
		const { turnId, operationId }: typeof source = index === 0 ? source : workspaceSource;
		const call: ICallReference = { index, attemptId: 1, stepId: 1, toolCallId: operationId };
		calls.push({ toolName: "execCommand", toolCallId: operationId });
		fixture.journal.append({ type: "tool.started", tool: "execCommand", call, turnId,
			input: "{}", target: "echo verified" });
		fixture.journal.append({ type: "operation.started", turnId, operationId, call,
			target: { tool: "execCommand", request } });
		fixture.journal.append({ type: "operation.finished", turnId, operationId,
			result: jobReport(request, operationId, index === 0 ? 1 : 0) });
	}

	fixture.journal.append(modelFinish(source.turnId, "网关断开", "failed", calls));
	await fixture.runtime.close();
	const approvals: IHostApproval[] = [];
	const launches: ILaunchRequest[] = [];
	const stopped: ITestGate = createGate();
	const settled: ITestGate = createGate();

	/**
	 * 第一次拒绝授权，第二次批准同一会话的宿主权限
	 * @param request 本次审批对应的已解析请求
	 */
	function approveHost(request: IHostApproval): ReturnType<THostApprover> {
		approvals.push(request);
		return Promise.resolve(approvals.length === 1 ? "deny" : "session");
	}

	/**
	 * 确认重跑重新解析记录中的实际工作目录
	 * @param request 重跑交给后端的目录解析请求
	 */
	function resolvePath(request: IResolvePathRequest): Promise<TResolvedPath> {
		assert.deepEqual(request, { workspaceRoot: root, path: root, type: "directory" });
		return Promise.resolve({ status: "resolved", path: root });
	}

	/**
	 * 记录获准的启动请求，并返回带测试输出的进程结算
	 * @param request 获得本次宿主批准后实际使用的请求
	 * @param onOutput 作业日志接收器
	 */
	function start(
		request: ILaunchRequest, onOutput: (channel: TOutputChannel, bytes: Uint8Array) => void,
	): Promise<TBackendStart> {
		launches.push(request);
		onOutput("stdout", Buffer.from("fixture verification passed"));
		/** 确认用户已经要求回收后台作业 */
		function stop(): Promise<void> {
			stopped.release();
			return Promise.resolve();
		}

		/** 返回测试后台进程收到的实际终止结果 */
		function exitAfterStop(): TBackendExit {
			return { status: "exited", exitCode: 130 };
		}

		return Promise.resolve({
			status: "started", process: {
				exited: launches.length === 1 ? Promise.resolve({ status: "exited", exitCode: 0 }) :
						stopped.promise.then(exitAfterStop),
				writeStdin: unexpectedBackend, closeStdin: unexpectedBackend, stop,
			},
		});
	}

	const backend: IExecutionBackend = {
		commands: { start }, resolvePath,
		files: {
			listFiles: unexpectedBackend, readFile: unexpectedBackend, searchFiles: unexpectedBackend,
			preparePatch: unexpectedBackend,
		},
	};
	const runtime: SessionRuntime = new SessionRuntime({
		config, workspaceRoot: root, journal: fixture.journal, backend, approveHost,
	});
	/**
	 * 等待后台作业的原始结算写入，而非只核对停止请求
	 * @param event 运行时传出的真实作业记录
	 */
	function observeStop(event: TRuntimeEvent): void {
		if (event.type === "effect" && event.result?.status === "stopped") {
			settled.release();
		}
	}

	runtime.subscribe(observeStop);
	try {
		await runtime.rerunVerification(source);
		assert.equal(launches.length, 0);
		await runtime.rerunVerification(source);
		assert.equal(approvals.length, 2);
		assert.notEqual(approvals[0]?.toolCallId, approvals[1]?.toolCallId);
		assert.deepEqual(launches, [original]);
		assert.equal(fixture.requests.length, 0);
		assert.partialDeepStrictEqual(runtime.review.current?.verifications, [
			{ status: "failed", exitCode: 1, previousRun: true },
			{ status: "passed", exitCode: 0, previousRun: true },
			{ status: "denied", attempt: true },
			{ status: "passed", exitCode: 0, attempt: true, output: "fixture verification passed" },
		]);
		await runtime.rerunVerification(workspaceSource);
		assert.deepEqual(launches, [original, workspaceRequest]);
		const jobId: string | undefined = runtime.review.current?.verifications.at(-1)?.jobId;
		assert.ok(jobId !== undefined);
		assert.equal(runtime.execution.stopExecution({ sessionId: jobId }).status, "stopping");
		await settled.promise;
		assert.equal(runtime.review.current?.verifications.at(-1)?.status, "stopped");
		assert.equal(fixture.journal.events.at(-1)?.data.type, "job.finished");
	} finally {
		await runtime.close();
	}
}

void test("SessionRuntime 未写入 turn.started 时不请求 Chat Completions", rejectTurnBeforeModel);
void test("SessionRuntime 未写入 operation.started 时不派发 applyPatch", rejectDispatchBeforeWrite);
void test("SessionRuntime 写入 operation.finished 失败时保留真实改动并阻断下一轮", retainAppliedAfterLogFailure);
void test("SessionRuntime 取消后保留 applyPatch 结果并在续接交回模型", { timeout: 8_000 }, retainLateCancellationResult);
void test("SessionRuntime 记录 request_limit 和已确认的 applyPatch，恢复后用户可继续", resumeAfterRequestLimit);
void test("SessionRuntime 在 applyPatch 后截断，直接继续与重开得到等价现场且零重放", compareRecovery);
void test("SessionRuntime 重跑 execCommand 时重新审批并记录结果，无须调用模型", rerunWithFreshApproval);

type TPlanReply = {
	/** 提供 SDK 的规划工具名 */
	readonly tool: "askUser" | "proposePlan" | "readGit" | "getCurrentDateTime";
	/** SDK 验证的工具调用输入 */
	readonly input: object;
} | {
	/** 普通模型轮次的结束正文 */
	readonly text: string;
};

/**
 * 模拟网关按固定顺序返回结构化工具请求或结束正文
 * @param context 管理模拟请求的测试
 * @param replies 逐次请求对应的固定结果
 * @param endpoints 可选的请求地址记录，用于验证配置切换
 */
function planGateway(context: TestContext, replies: readonly TPlanReply[], endpoints?: string[]): string[] {
	const requests: string[] = [];
	/**
	 * 记录完整请求，再从脚本返回当前模型步骤
	 * @param input SDK 构造的请求目标
	 * @param init HTTP 请求及 Chat Completions 正文
	 */
	async function mockFetch(input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> {
		const request: Request = new Request(input, init);
		const body: string = await request.text();
		const reply: TPlanReply | undefined = replies[requests.length];
		requests.push(body);
		endpoints?.push(request.url);
		assert.ok(reply !== undefined, "发生了未计划的模型请求");
		return "text" in reply ? sse({ role: "assistant", content: reply.text }, "stop") :
				sse({ role: "assistant", tool_calls: [{
					index: 0, id: `plan-tool-${String(requests.length)}`, type: "function",
					function: { name: reply.tool, arguments: JSON.stringify(reply.input) },
				}] }, "tool_calls");
	}

	context.mock.method(globalThis, "fetch", mockFetch);
	return requests;
}

/**
 * 在普通临时目录保存问题、已回答快照和后续批准的版本
 * @param context 设置模拟网关及清理日志
 */
async function persistPlanAnswer(context: TestContext): Promise<void> {
	const root: string = await realpath(await mkdtemp(join(tmpdir(), "nca-plan-")));
	const tracked: string = join(root, "tracked.txt");
	await writeFile(tracked, "before\n");
	const workspace: ISessionWorkspace = { executionRoot: root };
	const store: SessionStore = new SessionStore(join(root, "state"));
	const journal: ISessionJournal = await store.create(workspace);
	const backend: IExecutionBackend = {
		commands: { start: unexpectedBackend }, resolvePath: unexpectedBackend,
		files: {
			listFiles: unexpectedBackend, readFile: unexpectedBackend,
			searchFiles: unexpectedBackend, preparePatch: unexpectedBackend,
		},
	};
	const requests: string[] = planGateway(context, [
		{ tool: "askUser", input: { prompt: "选择要改动的文件", options: ["tracked.txt", "docs.md"] } },
		{ tool: "proposePlan", input: { goal: "更新目标文件", steps: ["修改 tracked.txt"], acceptance: ["比较内容"] } },
		{ tool: "proposePlan", input: { goal: "缩小改动范围", steps: ["只更新首行"], acceptance: ["比较第一行"] } },
		{ text: "已完成批准后的实施轮" },
	]);
	let runtime: SessionRuntime = new SessionRuntime({
		config, workspaceRoot: root, journal, backend, initialScope: "host",
	});
	try {
		runtime.enterPlan();
		assert.equal((await runtime.execution.applyPatch({ patch: patchText })).status, "denied");
		assert.equal((await runtime.execution.execCommand({ command: "exit 0", description: "检查" })).status, "denied");
		/** 尝试由用户重跑绕过规划限制 */
		function tryRerun(): Promise<void> {
			return runtime.rerunVerification({ turnId: "turn", operationId: "operation" });
		}

		await assert.rejects(tryRerun, /只允许查看/u);
		await runtime.startTurn("规划跨文件改动");
		assert.equal(requests.length, 1);
		assert.match(requests[0] ?? "", /"name":"readFile"/u);
		assert.doesNotMatch(requests[0] ?? "", /"name":"(?:applyPatch|execCommand|webSearch)"/u);
		const originalQuestion: IPlanQuestion | undefined = runtime.plan.question;
		assert.ok(originalQuestion !== undefined);
		const questionId: string = originalQuestion.id;
		assert.equal(journal.events.at(-1)?.version, SESSION_FORMAT_VERSION);
		await runtime.close();

		const reopened: ISessionJournal = await store.open(workspace, journal.id);
		runtime = new SessionRuntime({ workspaceRoot: root, journal: reopened });
		assert.deepEqual(runtime.plan.question, originalQuestion);
		/** 保存答案时模拟模型不可用，运行时必须保留下一步输入 */
		function answerWithoutModel(): Promise<void> {
			return runtime.answerPlanQuestion(questionId, "tracked.txt");
		}

		await assert.rejects(answerWithoutModel, /模型配置不可用/u);
		assert.deepEqual(runtime.plan.answer, { questionId: originalQuestion.id, text: "tracked.txt" });
		assert.equal(requests.length, 1);
		await runtime.close();

		const interrupted: ISessionJournal = await store.open(workspace, journal.id);
		interrupted.append(modelStart("interrupted-answer", "tracked.txt"));
		await interrupted.close();
		const answered: ISessionJournal = await store.open(workspace, journal.id);
		runtime = new SessionRuntime({ config, workspaceRoot: root, journal: answered });
		await assert.rejects(answerWithoutModel, /已回答/u);
		await runtime.continuePlanAnswer();
		assert.match(requests[1] ?? "", /"tool_call_id":"plan-tool-1"/u);
		assert.match(requests[1] ?? "", /"role":"user","content":"tracked\.txt"/u);
		assert.equal(runtime.plan.answer, undefined);
		assert.equal(runtime.plan.proposal?.version, 1);
		runtime.revisePlan(1);
		/** 尝试批准已经被修订替换的版本 */
		function approveOld(): Promise<void> {
			return runtime.approvePlan(1);
		}

		await assert.rejects(approveOld, /失效/u);
		await runtime.startTurn("只改第一行");
		const revised: IPlanState = runtime.plan;
		assert.equal(revised.proposal?.version, 2);
		await runtime.approvePlan(2);
		assert.equal(runtime.plan.active, false);
		assert.match(requests[3] ?? "", /实施已批准的计划 v2/u);
		assert.match(requests[3] ?? "", /"name":"getCurrentDateTime"/u);
		assert.doesNotMatch(requests[3]?.split("\"tools\":")[1] ?? "", /"name":"askUser"/u);
		assert.equal(await readFile(tracked, "utf8"), "before\n");
	} finally {
		await runtime.close();
		await rm(root, { recursive: true, force: true });
	}
}

/**
 * 在有暂存区和工作树修改的仓库中核对只读工具并拒绝变化后的计划
 * @param context 设置模拟网关与 Git 临时目录
 */
async function rejectPlanAfterBranchChange(context: TestContext): Promise<void> {
	const root: string = await realpath(await mkdtemp(join(tmpdir(), "nca-plan-git-")));
	const tracked: string = join(root, "tracked.txt");
	/**
	 * 在隔离测试仓库执行 Git 命令
	 * @param args Git 命令及参数
	 */
	function git(...args: string[]): void {
		execFileSync("git", args, { cwd: root, stdio: "pipe" });
	}

	const requests: string[] = planGateway(context, [
		{ tool: "readGit", input: { action: "status" } },
		{ tool: "proposePlan", input: { goal: "检查 tracked.txt", steps: ["修正首行"], acceptance: ["比较内容"] } },
	]);
	const runtime: SessionRuntime = new SessionRuntime({ config, workspaceRoot: root });
	try {
		git("init", "--initial-branch=first");
		await writeFile(tracked, "original\n");
		git("add", "tracked.txt");
		git("-c", "user.name=NCA Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "initial");
		git("branch", "second");
		await writeFile(tracked, "staged\n");
		git("add", "tracked.txt");
		await writeFile(tracked, "working\n");
		const indexFile: string = join(root, ".git", "index");
		const before: Buffer = await readFile(indexFile);
		runtime.enterPlan();
		await runtime.startTurn("检查 Git 中的已有改动");
		assert.deepEqual(await readFile(indexFile), before);
		assert.equal(await readFile(tracked, "utf8"), "working\n");
		assert.match(requests[1] ?? "", /tracked\.txt/u);
		assert.match(requests[1] ?? "", /tool_call_id/u);
		assert.equal(runtime.plan.proposal?.workspace.branch, "first");
		git("switch", "second");
		assert.equal((await readSessionWorkspace(root)).branch, "second");
		/** 尝试批准基于 first 分支生成的提案 */
		function approve(): Promise<void> {
			return runtime.approvePlan(1);
		}

		await assert.rejects(approve, /现场已变化/u);
		assert.equal(requests.length, 2);
		assert.equal(runtime.plan.proposal, undefined);
		assert.equal(runtime.plan.active, true);
	} finally {
		await runtime.close();
		await rm(root, { recursive: true, force: true });
	}
}

void test("Plan 在重启后保存 askUser 回答，拒绝旧版本并批准当前计划", persistPlanAnswer);
void test("Plan 查询 Git 保留暂存区和工作树字节，切分支后拒绝批准", rejectPlanAfterBranchChange);

/**
 * 测试取消问题不发请求且当前模式仍可接收新的规划任务
 * @param context 隔离模型响应和临时执行目录
 */
async function cancelPlanQuestion(context: TestContext): Promise<void> {
	const root: string = await realpath(await mkdtemp(join(tmpdir(), "nca-plan-cancel-")));
	const requests: string[] = planGateway(context, [
		{ tool: "askUser", input: { prompt: "需要选择目标", options: [] } },
		{ tool: "proposePlan", input: { goal: "应用新要求", steps: ["更新说明"], acceptance: ["比较文本"] } },
	]);
	const runtime: SessionRuntime = new SessionRuntime({ config, workspaceRoot: root });
	try {
		runtime.enterPlan();
		await runtime.startTurn("规划初始改动");
		const question: IPlanQuestion | undefined = runtime.plan.question;
		assert.ok(question !== undefined);
		await runtime.answerPlanQuestion(question.id);
		assert.equal(requests.length, 1);
		assert.deepEqual(runtime.plan, { active: true, revision: 0 });
		await runtime.startTurn("按新要求重新规划");
		assert.equal(requests.length, 2);
		assert.equal(runtime.plan.proposal?.goal, "应用新要求");
	} finally {
		await runtime.close();
		await rm(root, { recursive: true, force: true });
	}
}

/**
 * 在模型轮次开始后切换 profile，验证本轮和下一轮各自使用稳定配置
 * @param context 隔离两组模型配置和临时执行目录
 */
async function freezeTurnProfile(context: TestContext): Promise<void> {
	const root: string = await realpath(await mkdtemp(join(tmpdir(), "nca-profile-turn-")));
	const next: IOpenAIConfig = {
		...config, baseURL: "https://next.example.invalid/v1", modelName: "next-profile-model",
	};
	const endpoints: string[] = [];
	const requests: string[] = planGateway(context, [
		{ tool: "getCurrentDateTime", input: {} }, { text: "原轮结束" }, { text: "新轮结束" },
	], endpoints);
	let selected: IOpenAIConfig = config;
	/** 读取已经选中的下一轮配置 */
	function resolveConfig(): IOpenAIConfig {
		return selected;
	}

	const runtime: SessionRuntime = new SessionRuntime({ resolveConfig, workspaceRoot: root });
	/**
	 * 模拟用户在当前轮次发送后立即切换模型
	 * @param event 终端看到的调度事件
	 */
	function switchProfile(event: TRuntimeEvent): void {
		if (event.type === "turn.started" && selected === config) {
			selected = next;
			runtime.updatePreferences({ profile: "next" });
		}
	}

	const unsubscribe: () => void = runtime.subscribe(switchProfile);
	try {
		await runtime.startTurn("请查询当前时间");
		assert.equal(runtime.preferences.profile, "next");
		await runtime.startTurn("使用新配置");
		assert.deepEqual(endpoints, [
			`${config.baseURL}/chat/completions`, `${config.baseURL}/chat/completions`, `${next.baseURL}/chat/completions`,
		]);
		assert.match(requests[0] ?? "", /"model":"runtime-fixture"/u);
		assert.match(requests[1] ?? "", /"model":"runtime-fixture"/u);
		assert.match(requests[2] ?? "", /"model":"next-profile-model"/u);
		assert.match(requests[2] ?? "", /原轮结束/u);
	} finally {
		unsubscribe();
		await runtime.close();
		await rm(root, { recursive: true, force: true });
	}
}

void test("Plan 取消 askUser 时清除待答卡并等待新输入", cancelPlanQuestion);
void test("SessionRuntime 切换 profile 时保持当轮网关和下一轮历史", freezeTurnProfile);

/**
 * 将超出较小模型窗口的轮次标识交还给界面恢复草稿
 * @param context 隔离不应触发的模型请求
 */
async function reportContextExceeded(context: TestContext): Promise<void> {
	const root: string = await realpath(await mkdtemp(join(tmpdir(), "nca-small-window-")));
	const requests: string[] = planGateway(context, []);
	const runtime: SessionRuntime = new SessionRuntime({
		config: { ...config, contextWindow: 128 }, workspaceRoot: root,
	});
	let startedId: string | undefined;
	let failed: Extract<TRuntimeEvent, { type: "turn.finished" }> | undefined;
	/**
	 * 保存提交时及发生上下文错误时的视图事件
	 * @param event 来自同一模型轮次的运行时通知
	 */
	function observe(event: TRuntimeEvent): void {
		if (event.type === "turn.started") {
			startedId = event.id;
		} else if (event.type === "turn.finished") {
			failed = event;
		}
	}

	const unsubscribe: () => void = runtime.subscribe(observe);
	try {
		await runtime.startTurn("使用较小窗口发送请求");
		assert.equal(requests.length, 0);
		assert.ok(startedId !== undefined);
		assert.partialDeepStrictEqual(failed, { id: startedId, status: "failed", contextExceeded: true });
	} finally {
		unsubscribe();
		await runtime.close();
		await rm(root, { recursive: true, force: true });
	}
}

void test("SessionRuntime 的 ContextWindow 超限将提交轮次编号交回界面恢复草稿", reportContextExceeded);

/**
 * 验证网关返回 HTTP 401 时保存失败并可恢复此前成功的历史
 * @param context 用于模拟网关响应和隔离本地会话
 */
async function recoverAfterGatewayFailure(context: TestContext): Promise<void> {
	const root: string = await realpath(await mkdtemp(join(tmpdir(), "nca-gateway-failed-turn-")));
	const workspace: ISessionWorkspace = { executionRoot: root };
	const store: SessionStore = new SessionStore(join(root, "state"));
	const journal: ISessionJournal = await store.create(workspace);
	let runtime: SessionRuntime = new SessionRuntime({ config, workspaceRoot: root, journal });
	const bodies: string[] = [];
	const privateReply: string = "fixture-private-gateway-response";
	let finished: Extract<TRuntimeEvent, { type: "turn.finished" }> | undefined;

	/**
	 * 第一次答复成功，第二次拒绝认证，重新打开后返回普通答复
	 * @param input SDK 生成的请求地址
	 * @param init SDK 传入的请求数据
	 */
	async function gateway(input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> {
		const request: Request = new Request(input, init);
		assert.equal(request.url, `${config.baseURL}/chat/completions`);
		bodies.push(await request.text());
		if (bodies.length === 2) {
			return Response.json({ error: { message: privateReply, code: "invalid_api_key" } }, { status: 401 });
		}

		const content: string = bodies.length === 1 ? "首次成功回复" : "恢复后成功回复";
		return sse({ role: "assistant", content }, "stop");
	}

	/**
	 * 保存交给终端渲染的轮次终态
	 * @param event 运行时事件
	 */
	function observe(event: TRuntimeEvent): void {
		if (event.type === "turn.finished") {
			finished = event;
		}
	}

	context.mock.method(globalThis, "fetch", gateway);
	runtime.subscribe(observe);
	try {
		await runtime.startTurn("首次成功请求");
		await runtime.startTurn("认证失败请求");
		assert.equal(runtime.busy, false);
		assert.equal(runtime.readOnly, false);
		const failed: TSessionEventData | undefined = journal.events.at(-1)?.data;
		assert.equal(failed?.type, "turn.finished");
		assert.equal(failed.status, "failed");
		assert.match(failed.text, /HTTP 401/u);
		assert.equal(failed.history, undefined);
		assert.equal(failed.budget?.requests, 1);
		assert.partialDeepStrictEqual(finished, { id: failed.turnId, status: "failed", text: failed.text });
		assert.ok(!JSON.stringify(journal.events).includes(privateReply));
		assert.ok(!JSON.stringify(journal.events).includes(config.apiKey));
		await runtime.close();

		const reopened: ISessionJournal = await store.open(workspace, journal.id);
		runtime = new SessionRuntime({ config, workspaceRoot: root, journal: reopened });
		await runtime.startTurn("请继续处理");
		const completed: TSessionEventData | undefined = reopened.events.at(-1)?.data;
		assert.equal(completed?.type, "turn.finished");
		assert.equal(completed.status, "completed");
		assert.equal(completed.text, "恢复后成功回复");
		assert.match(bodies[2] ?? "", /首次成功回复/u);
		assert.match(bodies[2] ?? "", /上次未完成的用户请求：认证失败请求/u);
		assert.ok(!(bodies[2] ?? "").includes(privateReply));
	} finally {
		await runtime.close();
		await rm(root, { recursive: true, force: true });
	}
}

void test("SessionRuntime 保存 HTTP 401 失败终态，重开会话后可用原有历史继续", recoverAfterGatewayFailure);
