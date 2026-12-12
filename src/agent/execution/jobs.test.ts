import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate, setTimeout } from "node:timers/promises";

import { ExecutionJobs } from "./jobs.js";
import { ExecutionOutput } from "./output.js";
import type {
	ICommandBackend, IExecutionCallContext, IExecutionReport, ILaunchRequest, IRecordedExecution, IRunningProcess,
	TBackendExit, TBackendStart, TExecutionIntent, TExecutionResult, TOutputChannel, TRecordedExecutionResult,
} from "./types.js";

/** 测试命令使用注入的进程句柄，路径仅作契约数据 */
const REQUEST: ILaunchRequest = {
	workspaceRoot: "C:\\fixture", cwd: "C:\\fixture", scope: "workspace", description: "运行假命令",
	inputMode: "pipe", action: { kind: "command", command: "fake" },
};

class Deferred<TValue> {
	public readonly promise: Promise<TValue>;
	public resolve!: (value: TValue) => void;

	/** 创建由测试显式完成的 Promise */
	public constructor() {
		/**
		 * 保留可在断言后释放的完成函数
		 * @param resolve Promise 完成函数
		 */
		const capture: (resolve: (value: TValue) => void) => void = (resolve: (value: TValue) => void): void => {
			this.resolve = resolve;
		};

		this.promise = new Promise<TValue>(capture);
	}
}

class FakeProcess implements IRunningProcess {
	public readonly exit: Deferred<TBackendExit> = new Deferred<TBackendExit>();
	public readonly exited: Promise<TBackendExit> = this.exit.promise;
	public readonly stopped: Deferred<void> = new Deferred<void>();
	public readonly writes: string[] = [];
	public closes: number = 0;
	public stops: number = 0;
	public failStop: boolean = false;
	public autoStop: boolean = true;
	public blockedInput: Deferred<void> | undefined;
	public writing: boolean = false;

	/**
	 * 记录仍获准交付的写操作
	 * @param chars 请求写入的文本
	 * @param signal 当前输入的权限生命周期
	 */
	public async writeStdin(chars: string, signal: AbortSignal): Promise<void> {
		this.writing = true;
		await this.blockedInput?.promise;
		signal.throwIfAborted();
		this.writes.push(chars);
	}

	/**
	 * 记录已确认的 EOF
	 * @param signal 当前关闭请求的权限生命周期
	 */
	public closeStdin(signal: AbortSignal): Promise<void> {
		signal.throwIfAborted();
		this.closes += 1;
		return Promise.resolve();
	}

	/** 记录停止请求，并由测试决定何时确认进程树退出 */
	public stop(): Promise<void> {
		this.stops += 1;
		if (this.failStop) {
			return Promise.reject(new Error("Job 仍在运行"));
		}

		if (this.autoStop) {
			this.exit.resolve({ status: "exited", exitCode: 0 });
			return Promise.resolve();
		}

		return this.stopped.promise;
	}
}

class FakeBackend implements ICommandBackend {
	public readonly child: FakeProcess = new FakeProcess();
	public readonly accepted: Deferred<void> = new Deferred<void>();
	public startup: Deferred<void> | undefined;
	public signal: AbortSignal | undefined;
	private onOutput: ((channel: TOutputChannel, bytes: Uint8Array) => void) | undefined;

	/**
	 * 暂停或交回主体测试控制的进程句柄
	 * @param request 后端收到的启动参数
	 * @param onOutput 接收进程输出的函数
	 * @param signal 后端启动阶段的取消信号
	 */
	public async start(
		request: ILaunchRequest, onOutput: (channel: TOutputChannel, bytes: Uint8Array) => void, signal: AbortSignal,
	): Promise<TBackendStart> {
		assert.equal(request.action.kind, "command");
		this.onOutput = onOutput;
		this.signal = signal;
		this.accepted.resolve();
		await this.startup?.promise;
		return { status: "started", shell: "fake", process: this.child };
	}

	/**
	 * 发送一块假进程输出
	 * @param channel 模拟的输出通道
	 * @param text 模拟的文本
	 */
	public emit(channel: TOutputChannel, text: string): void {
		this.onOutput?.(channel, Buffer.from(text));
	}
}

/**
 * 断言结果带有已成功启动的作业快照
 * @param result 本次执行调用的结果
 */
function report(result: TExecutionResult): IExecutionReport {
	assert.ok("sessionId" in result);
	return result;
}

/** 检查软等待交回后轮次取消不会中断此作业，并验证 stdin 字段语义 */
async function handoff(): Promise<void> {
	const backend: FakeBackend = new FakeBackend();
	const jobs: ExecutionJobs = new ExecutionJobs(backend);
	const turn: AbortController = new AbortController();
	const first: IExecutionReport = report(await jobs.run(REQUEST, { yieldTimeMs: 0, signal: turn.signal }));
	assert.equal(first.status, "running");
	assert.equal(first.shell, "fake");
	turn.abort();
	assert.equal(backend.signal?.aborted, false);
	assert.equal(backend.child.stops, 0);
	const next: Promise<TExecutionResult> = jobs.writeStdin({ sessionId: first.sessionId, waitMs: 1000 });
	await setImmediate();
	backend.emit("stdout", "首段\n");
	const page: IExecutionReport = report(await next);
	assert.deepEqual(page.output.chunks, [{ channel: "stdout", text: "首段\n" }]);
	const written: IExecutionReport = report(await jobs.writeStdin({
		sessionId: first.sessionId, cursor: page.output.nextCursor, chars: "原样\n", closeStdin: true,
	}));
	assert.deepEqual(written.output.chunks, []);
	assert.deepEqual(backend.child.writes, ["原样\n"]);
	assert.equal(backend.child.closes, 1);
	assert.equal((await jobs.writeStdin({ sessionId: first.sessionId, chars: "继续" })).status, "invalid_input");
	await jobs.close();
}

/** 检查正常非零退出保留 stderr，结算后的作业只读 */
async function nonzeroExit(): Promise<void> {
	const backend: FakeBackend = new FakeBackend();
	const jobs: ExecutionJobs = new ExecutionJobs(backend);
	const promise: Promise<TExecutionResult> = jobs.run(REQUEST);
	await backend.accepted.promise;
	backend.emit("stderr", "诊断\n");
	backend.child.exit.resolve({ status: "exited", exitCode: 23 });
	const result: IExecutionReport = report(await promise);
	assert.equal(result.status, "exited");
	assert.equal(result.exitCode, 23);
	assert.deepEqual(result.output.chunks, [{ channel: "stderr", text: "诊断\n" }]);
	assert.equal(jobs.list()[0]?.sessionId, result.sessionId);
	assert.equal(jobs.getActiveJob(result.sessionId), undefined);
	assert.equal((await jobs.writeStdin({ sessionId: result.sessionId, chars: "输入" })).status, "invalid_input");
	assert.equal((await jobs.writeStdin({ sessionId: result.sessionId, chars: "" })).status, "exited");
}

/** 检查重复停止复用一个请求，并等待后端树回收确认 */
async function stopAndWait(): Promise<void> {
	const backend: FakeBackend = new FakeBackend();
	backend.child.autoStop = false;
	const jobs: ExecutionJobs = new ExecutionJobs(backend);
	const start: IExecutionReport = report(await jobs.run(REQUEST, { yieldTimeMs: 0 }));
	assert.equal(jobs.stop(start.sessionId).status, "stopping");
	assert.equal(jobs.stop(start.sessionId).status, "stopping");
	await setImmediate();
	assert.equal(backend.child.stops, 1);
	backend.child.exit.resolve({ status: "exited", exitCode: 1 });
	await setImmediate();
	assert.equal(jobs.stop(start.sessionId).status, "stopping");
	backend.child.stopped.resolve();
	await jobs.close();
	assert.equal(jobs.stop(start.sessionId).status, "stopped");
	assert.equal(backend.child.stops, 1);
	assert.equal(jobs.stop("missing").status, "not_found");
}

/** 检查硬超时在后端启动成功后才开始，并与软等待独立 */
async function hardDeadline(): Promise<void> {
	const backend: FakeBackend = new FakeBackend();
	backend.startup = new Deferred<void>();
	const jobs: ExecutionJobs = new ExecutionJobs(backend);
	const startup: Promise<TExecutionResult> = jobs.run(REQUEST, { yieldTimeMs: 0, timeoutMs: 15 });
	await backend.accepted.promise;
	await setTimeout(25);
	assert.equal(backend.child.stops, 0);
	backend.startup.resolve();
	const running: IExecutionReport = report(await startup);
	assert.equal(running.status, "running");
	const timeout: IExecutionReport = report(await jobs.writeStdin({ sessionId: running.sessionId, waitMs: 1000 }));
	assert.ok(timeout.status === "stopping" || timeout.status === "timed_out");
	await jobs.close();
	assert.equal(jobs.stop(running.sessionId).status, "timed_out");
	assert.equal(backend.child.stops, 1);
}

/** 检查撤销未启动的权限时也能回收取消后才成功的进程 */
async function lateStart(): Promise<void> {
	const backend: FakeBackend = new FakeBackend();
	backend.startup = new Deferred<void>();
	backend.child.autoStop = false;
	const events: string[] = [];
	/**
	 * 核对启动意图先于实际进程并保留晚到结果
	 * @param intent 实际授权后的启动
	 * @param context 发起启动的工具调用
	 */
	function record(intent: TExecutionIntent, context: IExecutionCallContext | undefined): IRecordedExecution {
		assert.equal(backend.signal, undefined);
		assert.equal(intent.tool, "execCommand");
		assert.equal(context?.toolCallId, "calling-turn");
		events.push("begin");

		/**
		 * 把后台启动的真实结果附加到原记录
		 * @param result 后端晚到的启动结果
		 */
		function finish(result: TRecordedExecutionResult): void {
			events.push(`finished:${result.status}`);
		}

		/**
		 * 只在后端确认退出时追加最终状态
		 * @param result 已终止的真实作业
		 */
		function settle(result: IExecutionReport): void {
			events.push(`settled:${result.status}`);
		}

		return { finish, settle };
	}

	const jobs: ExecutionJobs = new ExecutionJobs(backend, record);
	const startup: Promise<TExecutionResult> = jobs.run({ ...REQUEST, scope: "host" }, {
		context: { toolCallId: "calling-turn" },
	});
	await backend.accepted.promise;
	const revocation: Promise<void> = jobs.stopScope("host");
	assert.equal(backend.signal?.aborted, true);
	assert.equal((await startup).status, "cancelled");
	assert.deepEqual(events, ["begin"]);
	backend.startup.resolve();
	assert.deepEqual(jobs.list(), []);
	await setImmediate();
	assert.equal(backend.child.stops, 1);
	backend.child.exit.resolve({ status: "exited", exitCode: 0 });
	backend.child.stopped.resolve();
	await revocation;
	assert.deepEqual(events, ["begin", "finished:running", "settled:stopped"]);
}

/** 核对持久化故障阻止副作用，同时保留已发生的输入和作业结算 */
async function recordJobMutations(): Promise<void> {
	const backend: FakeBackend = new FakeBackend();
	const events: [TExecutionIntent["tool"], TRecordedExecutionResult | undefined][] = [];
	let failNext: boolean = true;
	/**
	 * 模拟同步意图记录与可检查的结算事件
	 * @param intent 本次实际启动、输入或停止
	 */
	function record(intent: TExecutionIntent): IRecordedExecution {
		if (failNext) {
			failNext = false;
			throw new Error("日志写入失败");
		}

		if (intent.tool === "writeStdin") {
			assert.equal(intent.inputBytes, Buffer.byteLength("原样"));
			assert.equal(intent.closeStdin, true);
			assert.ok(!("chars" in intent));
			assert.deepEqual(backend.child.writes, []);
			assert.equal(backend.child.closes, 0);
		} else if (intent.tool === "stopExecution") {
			assert.equal(backend.child.stops, 0);
		}

		const { tool }: TExecutionIntent = intent;
		events.push([tool, undefined]);

		/**
		 * 保存每次操作的后端结果
		 * @param result 已确认的启动、输入或停止结果
		 */
		function finish(result: TRecordedExecutionResult): void {
			events.push([tool, result]);
		}

		/**
		 * 保存真实进程退出后最终可用的结果
		 * @param result 结算的作业报告
		 */
		function settle(result: IExecutionReport): void {
			events.push([tool, result]);
		}

		return { finish, settle };
	}

	const jobs: ExecutionJobs = new ExecutionJobs(backend, record);
	await assert.rejects(jobs.run(REQUEST), /日志写入失败/u);
	assert.equal(backend.signal, undefined);
	const started: IExecutionReport = report(await jobs.run(REQUEST, { yieldTimeMs: 0 }));
	assert.equal((await jobs.writeStdin({ sessionId: started.sessionId })).status, "running");
	assert.equal(events.length, 2);
	assert.deepEqual(events[0], ["execCommand", undefined]);
	assert.equal(events[1]?.[1]?.status, "running");

	await jobs.writeStdin({ sessionId: started.sessionId, chars: "原样", closeStdin: true });
	assert.deepEqual(backend.child.writes, ["原样"]);
	assert.equal(backend.child.closes, 1);
	assert.deepEqual(events[3], ["writeStdin", { status: "ok", wrote: true, closed: true }]);
	assert.equal(jobs.stop(started.sessionId).status, "stopping");
	assert.equal(jobs.stop(started.sessionId).status, "stopping");
	await jobs.close();
	assert.equal(backend.child.stops, 1);
	assert.deepEqual(events.slice(4), [
		["stopExecution", undefined],
		["execCommand", jobs.stop(started.sessionId)],
		["stopExecution", jobs.stop(started.sessionId)],
	]);
}

/** 检查权限撤销同步阻止处于等待状态的 stdin 写入 */
async function revokeInput(): Promise<void> {
	const backend: FakeBackend = new FakeBackend();
	backend.child.blockedInput = new Deferred<void>();
	const jobs: ExecutionJobs = new ExecutionJobs(backend);
	const running: IExecutionReport = report(await jobs.run({ ...REQUEST, scope: "host" }, { yieldTimeMs: 0 }));
	const writing: Promise<TExecutionResult> = jobs.writeStdin({ sessionId: running.sessionId, chars: "被取消" });
	await setImmediate();
	assert.equal(backend.child.writing, true);
	const stopped: Promise<void> = jobs.stopScope("host");
	backend.child.blockedInput.resolve();
	assert.equal((await writing).status, "cancelled");
	assert.deepEqual(backend.child.writes, []);
	await stopped;
}

/** 检查轮次在作业尚未交回前取消会回收该前台进程 */
async function cancelForeground(): Promise<void> {
	const backend: FakeBackend = new FakeBackend();
	const jobs: ExecutionJobs = new ExecutionJobs(backend);
	const turn: AbortController = new AbortController();
	const foreground: Promise<TExecutionResult> = jobs.run(REQUEST, { signal: turn.signal });
	await backend.accepted.promise;
	await setImmediate();
	assert.deepEqual(jobs.list(), []);
	turn.abort();
	assert.equal((await foreground).status, "cancelled");
	await jobs.close();
	assert.equal(backend.child.stops, 1);
	assert.deepEqual(jobs.list(), []);
}

/** 检查终止失败会保留作业，以便再次关闭并确认回收 */
async function retryClose(): Promise<void> {
	const backend: FakeBackend = new FakeBackend();
	backend.child.failStop = true;
	const jobs: ExecutionJobs = new ExecutionJobs(backend);
	const running: IExecutionReport = report(await jobs.run(REQUEST, { yieldTimeMs: 0 }));
	await assert.rejects(jobs.close(), AggregateError);
	assert.equal(jobs.list()[0]?.status, "running");
	assert.match(report(await jobs.writeStdin({ sessionId: running.sessionId })).message ?? "", /进程树/u);
	assert.equal((await jobs.run(REQUEST)).status, "unavailable");
	backend.child.failStop = false;
	await jobs.close();
	assert.equal(jobs.list()[0]?.status, "stopped");
	assert.equal(backend.child.stops, 2);
}

/** 检查跨数据块的 UTF-8 和 VT 序列在工具输出中不会产生乱码或转义 */
function safeOutput(): void {
	const output: ExecutionOutput = new ExecutionOutput();
	const emoji: Buffer = Buffer.from("🙂");
	output.append("terminal", Buffer.from("\u001b[31"));
	output.append("terminal", Buffer.from("m可见\u001b]52;secret"));
	output.append("stderr", Buffer.from("诊断\r\n"));
	output.append("terminal", Buffer.from("\u0007"));
	output.append("terminal", emoji.subarray(0, 1));
	output.append("terminal", emoji.subarray(1));
	output.finish();
	assert.deepEqual(output.read().chunks, [
		{ channel: "terminal", text: "可见" },
		{ channel: "stderr", text: "诊断\n" },
		{ channel: "terminal", text: "🙂" },
	]);
}

/** 检查日志保留窗口和分页都不会切断 UTF-8 字符或让游标跨过缺口 */
function outputWindow(): void {
	const output: ExecutionOutput = new ExecutionOutput();
	output.append("stderr", Buffer.from("旧内容"));
	const body: string = `${"界".repeat(90_000)}tail`;
	output.append("stdout", Buffer.from(body));
	assert.equal(output.endCursor, Buffer.byteLength("旧内容" + body));
	assert.ok(output.endCursor - output.startCursor <= 256 * 1024);
	let cursor: number = 0;
	let restored: string = "";
	while (cursor < output.endCursor) {
		const page: ReturnType<ExecutionOutput["read"]> = output.read(cursor);
		assert.equal(page.expired, cursor === 0);
		assert.ok(page.nextCursor > cursor);
		assert.ok(page.nextCursor - page.startCursor <= 16 * 1024);
		assert.equal(page.truncated, page.nextCursor < output.endCursor);
		for (const chunk of page.chunks) {
			assert.equal(chunk.channel, "stdout");
			assert.doesNotMatch(chunk.text, /\uFFFD/u);
			restored += chunk.text;
		}

		cursor = page.nextCursor;
	}

	assert.equal(restored, Buffer.from(body).subarray(output.startCursor - Buffer.byteLength("旧内容")).toString());
}

/** 核对带缓冲输出的等待直到真实退出才结束，并能按字节游标找到跨页错误 */
async function waitForExit(): Promise<void> {
	const backend: FakeBackend = new FakeBackend();
	const jobs: ExecutionJobs = new ExecutionJobs(backend);
	const { sessionId }: IExecutionReport = report(await jobs.run(REQUEST, { yieldTimeMs: 0 }));
	const prefix: string = "编译中……\n".repeat(3_000);
	backend.emit("stdout", prefix);
	const waiting: Promise<TExecutionResult> = jobs.writeStdin({ sessionId, waitForExit: true, waitMs: 30_000 });
	backend.emit("stderr", "\u001b[31mERR");
	backend.emit("stderr", "OR missing.ts:42\u001b[0m\n");
	backend.emit("stdout", "尾部日志".repeat(500));
	await setImmediate();
	assert.equal(await Promise.race([waiting, Promise.resolve("pending")]), "pending");
	backend.child.exit.resolve({ status: "exited", exitCode: 5 });
	const result: IExecutionReport = report(await waiting);
	assert.equal(result.exitCode, 5);
	assert.equal(result.output.truncated, true);
	assert.ok(result.message !== undefined && result.message.includes(`cursor=${String(Buffer.byteLength(prefix))}`));
	assert.ok(result.message.includes("ERROR missing.ts:42"));
	assert.equal(result.message.includes("\u001b"), false);
	const page: IExecutionReport = report(await jobs.writeStdin({ sessionId, cursor: Buffer.byteLength(prefix) }));
	assert.equal(page.output.chunks[0]?.text, "ERROR missing.ts:42\n");
	assert.deepEqual(backend.child.writes, []);
	assert.equal(backend.child.stops, 0);
	await jobs.close();
}

/** 验证等待超时或取消不会回收已交回作业，其他会话不能凭旧编号读取 */
async function cancelObservation(): Promise<void> {
	const backend: FakeBackend = new FakeBackend();
	const jobs: ExecutionJobs = new ExecutionJobs(backend);
	const other: ExecutionJobs = new ExecutionJobs(new FakeBackend());
	const { sessionId }: IExecutionReport = report(await jobs.run(REQUEST, { yieldTimeMs: 0 }));
	const input = { sessionId, waitForExit: true } satisfies Parameters<ExecutionJobs["writeStdin"]>[0];
	assert.equal((await other.writeStdin(input)).status, "not_found");
	assert.equal((await jobs.writeStdin({ ...input, waitMs: 900_001 })).status, "invalid_input");
	assert.equal((await jobs.writeStdin({ ...input, waitMs: 2 })).status, "running");
	const controller: AbortController = new AbortController();
	const waiting: Promise<TExecutionResult> = jobs.writeStdin(input, controller.signal);
	controller.abort();
	assert.equal((await waiting).status, "cancelled");
	assert.equal(backend.child.stops, 0);
	const retry: Promise<TExecutionResult> = jobs.writeStdin(input);
	backend.child.exit.resolve({ status: "exited", exitCode: 0 });
	const silent: IExecutionReport = report(await retry);
	assert.equal(silent.exitCode, 0);
	assert.deepEqual(silent.output.chunks, []);
	await Promise.all([jobs.close(), other.close()]);
}

void test("writeStdin 使用 waitForExit 跳过中间输出并返回退出码和跨页错误", waitForExit);
void test("writeStdin 等待超时或取消后同一 sessionId 仍能等到无输出的成功退出", cancelObservation);
void test("ExecutionJobs 软等待交回的 pipe 作业跨轮可写入和读取", handoff);
void test("ExecutionJobs 非零 exitCode 保留诊断并将已结算作业置为只读", nonzeroExit);
void test("stopExecution 在 Job 回收确认前保持 stopping 且不重复终止", stopAndWait);
void test("ExecutionJobs 从后端启动成功起计算 timeoutMs 并独立软等待", hardDeadline);
void test("ExecutionJobs 撤销时回收晚到的 host 进程且不交回 sessionId", lateStart);
void test("ExecutionJobs 撤销 host 权限时取消在途 stdin 写入", revokeInput);
void test("ExecutionJobs 轮次取消回收尚未交回的前台进程", cancelForeground);
void test("ExecutionJobs 先持久化 execCommand、stdin 与 stopExecution 意图并记录实际结果", recordJobMutations);
void test("ExecutionJobs close 终止失败时保留可再次回收的作业", retryClose);
void test("ExecutionOutput 保留 UTF-8 字符和通道顺序并剥离分块 VT 序列", safeOutput);
void test("ExecutionOutput 溢出标记 expired 并沿 UTF-8 边界继续分页", outputWindow);
