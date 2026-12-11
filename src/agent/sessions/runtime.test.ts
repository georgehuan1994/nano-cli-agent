import assert from "node:assert/strict";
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
import { TURN_REQUEST_LIMIT } from "../turnBudget.js";
import { SessionRuntime, type TRuntimeEvent } from "./runtime.js";
import type { ISessionJournal, TSessionEvent, TSessionEventData } from "./store.js";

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
 */
async function runtimeFixture(
	context: TestContext, failOn?: TSessionEventData["type"], holdResult?: Promise<void>,
	exhaustRequests: boolean = false,
): Promise<IRuntimeFixture> {
	const root: string = await realpath(await mkdtemp(join(tmpdir(), "nca-runtime-test-")));
	const target: string = join(root, "tracked.txt");
	await writeFile(target, "before\n");
	const id: string = "test-session";
	const saved: TSessionEvent[] = [];
	const attempts: TSessionEventData["type"][] = [];
	const requests: Request[] = [];
	const effects: TEffectEvent[] = [];
	const wrote: ITestGate = createGate();

	/**
	 * 写入日志或模拟磁盘返回错误
	 * @param data 本次尝试写入的事实
	 */
	function append(data: TSessionEventData): TSessionEvent {
		attempts.push(data.type);
		if (data.type === failOn) {
			throw new Error("模拟磁盘写入失败");
		}

		const event: TSessionEvent = { version: 1, sessionId: id, seq: saved.length + 1, at: "", data };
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
	return { runtime, target, requests, attempts, effects, journal, wrote: wrote.promise };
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
	assert.deepEqual(fixture.attempts, ["session.created", "turn.started", "operation.started"]);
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
	assert.deepEqual(fixture.attempts, ["session.created", "turn.started", "operation.started", "operation.finished"]);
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
	fixture.journal.append({ type: "turn.started", turnId: source.turnId, prompt: "核对测试状态" });
	fixture.journal.append({
		type: "operation.started", ...source, tool: "execCommand", target: { tool: "execCommand", request: original },
	});
	fixture.journal.append({ type: "operation.finished", ...source, result: { status: "exited", exitCode: 1 } });
	fixture.journal.append({
		type: "operation.started", ...workspaceSource, tool: "execCommand",
		target: { tool: "execCommand", request: workspaceRequest },
	});
	fixture.journal.append({ type: "operation.finished", ...workspaceSource, result: { status: "exited", exitCode: 0 } });
	fixture.journal.append({ type: "turn.finished", turnId: source.turnId, status: "failed", text: "网关断开" });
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
void test("SessionRuntime 重跑 execCommand 时重新审批并记录结果，无须调用模型", rerunWithFreshApproval);
