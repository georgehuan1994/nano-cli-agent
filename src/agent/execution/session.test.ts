import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";

import type { IOpenAIConfig } from "../../types.js";
import { SessionHistory } from "../context/sessionHistory.js";
import { type IRunResult, runAgent, type TToolEvent } from "../runAgent.js";
import { ExecutionSession, type IHostApproval, type THostApprover } from "./session.js";
import type {
	ICommandBackend,
	IExecutionBackend,
	IExecutionFailure,
	IExecutionReport,
	IExecutionTerminal,
	IFileBackend,
	ILaunchRequest,
	IRecordedExecution,
	IResolvePathRequest,
	IRunningProcess,
	TBackendExit,
	TBackendStart,
	TExecutionIntent,
	TExecutionResult,
	TOutputChannel,
	TRecordedExecutionResult,
	TResolvedPath,
	TTerminalEvent,
} from "./types.js";

const workspaceRoot: string = resolve(tmpdir(), "nano-session-test", "work");

interface IDeferred<TValue> {
	/** 由测试推进的异步操作 */
	promise: Promise<TValue>;
	/**
	 * 使操作完成
	 * @param value 要交回的值
	 */
	resolve(value: TValue): void;
}

/** 创建由测试控制结算时机的 Promise */
function deferred<TValue>(): IDeferred<TValue> {
	let settle: ((value: TValue) => void) | undefined;
	/**
	 * 捕获由测试触发的结算
	 * @param fulfill Promise 的完成回调
	 */
	function capture(fulfill: (value: TValue) => void): void {
		settle = fulfill;
	}

	const promise: Promise<TValue> = new Promise<TValue>(capture);
	/**
	 * 完成原请求
	 * @param value 要交回的值
	 */
	function finish(value: TValue): void {
		assert.ok(settle);
		settle(value);
	}

	return { promise, resolve: finish };
}

class FakeProcess implements IRunningProcess {
	readonly #exit: IDeferred<TBackendExit> = deferred<TBackendExit>();
	/** 后端模拟的退出信号 */
	public readonly exited: Promise<TBackendExit> = this.#exit.promise;
	/** 写到模拟子进程的输入 */
	public readonly inputs: string[] = [];
	/** 可信键盘或终端回应发送的字符和字节 */
	public readonly terminalInputs: (string | Uint8Array)[] = [];
	/** 终端网格尺寸调整 */
	public readonly terminalSizes: [number, number][] = [];
	/** 发起终止的次数 */
	public stops: number = 0;

	/**
	 * 记录发送的输入
	 * @param chars 本次写入的文本
	 */
	public writeStdin(chars: string): Promise<void> {
		this.inputs.push(chars);
		return Promise.resolve();
	}

	/** 接收测试中的 EOF */
	public closeStdin(): Promise<void> {
		return Promise.resolve();
	}

	/**
	 * 保存实际界面送来的终端数据
	 * @param data 原始终端输入
	 * @param signal 当前输入的有效期
	 */
	public writeTerminal(data: string | Uint8Array, signal: AbortSignal): Promise<void> {
		signal.throwIfAborted();
		this.terminalInputs.push(data);
		return Promise.resolve();
	}

	/**
	 * 保存界面请求的伪终端大小
	 * @param columns 字符列数
	 * @param rows 字符行数
	 * @param signal 当前界面的有效期
	 */
	public resizeTerminal(columns: number, rows: number, signal: AbortSignal): Promise<void> {
		signal.throwIfAborted();
		this.terminalSizes.push([columns, rows]);
		return Promise.resolve();
	}

	/** 模拟后端结束整棵进程树 */
	public stop(): Promise<void> {
		this.stops++;
		this.#exit.resolve({ status: "exited", exitCode: 0 });
		return Promise.resolve();
	}

	/**
	 * 由测试控制命令正常报告的退出码
	 * @param code 已确认的退出码
	 */
	public exit(code: number): void {
		this.#exit.resolve({ status: "exited", exitCode: code });
	}
}

/** 当前场景只需要模拟执行进程 */
function unavailableFile(): Promise<IExecutionFailure> {
	return Promise.resolve({ status: "unavailable", message: "此夹具没有文件操作。" });
}

const fakeFiles: IFileBackend = {
	listFiles: unavailableFile,
	readFile: unavailableFile,
	searchFiles: unavailableFile,
	preparePatch: unavailableFile,
};

class FakeBackend implements IExecutionBackend, ICommandBackend {
	/** 所有进程启动都记录在此夹具中 */
	public readonly commands: ICommandBackend = this;
	/** 测试使用的空文件后端 */
	public readonly files: IFileBackend = fakeFiles;
	/** 模拟入口是否能启动 PTY */
	public readonly terminalAvailable: boolean;
	/** 交给后端的请求顺序 */
	public readonly launches: ILaunchRequest[] = [];
	/** 模拟创建的进程 */
	public readonly processes: FakeProcess[] = [];

	/**
	 * 创建可记录启动请求的后端
	 * @param terminalAvailable 当前入口启用的 PTY 能力
	 */
	public constructor(terminalAvailable: boolean = true) {
		this.terminalAvailable = terminalAvailable;
	}

	/**
	 * 返回相对会话根解析的模拟目录
	 * @param request 本次尝试解析的路径
	 */
	public resolvePath(request: IResolvePathRequest): Promise<TResolvedPath> {
		return Promise.resolve({ status: "resolved", path: resolve(request.workspaceRoot, request.path) });
	}

	/**
	 * 捕获已经解析权限的启动
	 * @param request 实际使用的参数
	 * @param onOutput 接收模拟的启动输出
	 */
	public start(
		request: ILaunchRequest, onOutput: (channel: TOutputChannel, bytes: Uint8Array) => void,
	): Promise<TBackendStart> {
		const process: FakeProcess = new FakeProcess();
		this.launches.push(request);
		this.processes.push(process);
		if (request.inputMode === "pty") {
			onOutput("terminal", Buffer.from("\u001b[32m已连接\u001b[0m"));
		}

		return Promise.resolve({ status: "started", process, shell: "powershell-7" });
	}
}

/**
 * 从成功的启动结果提取测试要操作的编号
 * @param result 管理器返回的启动结果
 */
function sessionIdOf(result: TExecutionResult): string {
	assert.ok("sessionId" in result);
	return result.sessionId;
}

/** 验证命令及代码共享工作区、输入参数和真实 cwd 语义 */
async function resolveCommands(): Promise<void> {
	const backend: FakeBackend = new FakeBackend();
	const intents: TExecutionIntent[] = [];
	/**
	 * 捕获两种不同工具解析出的具体意图
	 * @param intent 已确认目录和执行范围的启动请求
	 */
	function recordExecution(intent: TExecutionIntent): undefined {
		intents.push(intent);
		return undefined;
	}

	const session: ExecutionSession = new ExecutionSession({ backend, workspaceRoot, recordExecution });
	try {
		const result: TExecutionResult = await session.execCommand({
			command: "  git status  ", description: "查看变更", cwd: "../other", yieldTimeMs: 0,
		});
		assert.equal(result.status, "running");
		assert.deepEqual(backend.launches[0], {
			workspaceRoot, scope: "workspace", cwd: resolve(workspaceRoot, "../other"), inputMode: "none",
			description: "查看变更", action: { kind: "command", command: "  git status  " },
		});
		const python: TExecutionResult = await session.runCode({
			language: "python", source: "print('原样')\n", description: "运行源码", yieldTimeMs: 0,
		});
		assert.equal(python.status, "running");
		assert.deepEqual(backend.launches[1]?.action, { kind: "code", language: "python", source: "print('原样')\n" });
		assert.equal(backend.launches[1].cwd, workspaceRoot);
		assert.deepEqual(intents, [
			{ tool: "execCommand", request: backend.launches[0] }, { tool: "runCode", request: backend.launches[1] },
		]);
		assert.equal(session.workspaceRoot, workspaceRoot);
	} finally {
		await session.close();
	}
}

/** 验证模型声明的权限理由本身不能授予宿主权限 */
async function denyWithoutApproval(): Promise<void> {
	const backend: FakeBackend = new FakeBackend();
	const session: ExecutionSession = new ExecutionSession({ backend, workspaceRoot });
	try {
		const pty: TExecutionResult = await session.execCommand({
			command: "interactive", description: "请求 PTY", inputMode: "pty",
		});
		const host: TExecutionResult = await session.execCommand({
			command: "outside", description: "请求宿主", hostReason: "需要外部权限",
		});
		assert.equal(pty.status, "denied");
		assert.equal(host.status, "denied");
		assert.equal(backend.launches.length, 0);
		assert.deepEqual(session.listExecutions(), []);
	} finally {
		await session.close();
	}
}

/** 验证关闭 PTY 的入口在授权显示前拒绝请求 */
async function denyDisabledTerminal(): Promise<void> {
	const backend: FakeBackend = new FakeBackend(false);
	let prompts: number = 0;
	/** 如果显示了不必要的宿主审批，记录这次请求 */
	function approveHost(): ReturnType<THostApprover> {
		prompts++;
		return Promise.resolve("once");
	}

	const session: ExecutionSession = new ExecutionSession({ backend, workspaceRoot, approveHost });
	try {
		const result: TExecutionResult = await session.execCommand({
			command: "interactive", description: "请求 PTY", inputMode: "pty",
		});
		assert.equal(result.status, "unavailable");
		assert.equal(prompts, 0);
		assert.deepEqual(backend.launches, []);
	} finally {
		await session.close();
	}
}

/** 验证仅本次批准启动的宿主作业，读、写和停止按各自权限处理 */
async function authorizeInputSeparately(): Promise<void> {
	const backend: FakeBackend = new FakeBackend();
	const requests: IHostApproval[] = [];
	/**
	 * 批准启动和第二个写入请求
	 * @param request 实际提交的审批内容
	 */
	function approveHost(request: IHostApproval): ReturnType<THostApprover> {
		requests.push(request);
		return Promise.resolve(requests.length === 2 ? "deny" : "once");
	}

	const session: ExecutionSession = new ExecutionSession({ backend, workspaceRoot, approveHost });
	try {
		const first: TExecutionResult = await session.execCommand({
			command: "shell", description: "启动交互", inputMode: "pipe", hostReason: "一次",
			yieldTimeMs: 0,
		}, { toolCallId: "first-call" });
		const sessionId: string = sessionIdOf(first);
		assert.equal(first.scope, "host");
		assert.equal(session.scope, "workspace");
		assert.equal(requests[0]?.toolCallId, "first-call");
		assert.ok(Object.isFrozen(requests[0].action));
		assert.equal((await session.writeStdin({ sessionId, chars: "" })).status, "running");
		assert.equal((await session.writeStdin({ sessionId, chars: "不能发送" })).status, "denied");
		assert.equal((await session.writeStdin({ sessionId, chars: "已批准" })).status, "running");
		assert.deepEqual(backend.processes[0]?.inputs, ["已批准"]);
		assert.equal(requests.length, 3);
		assert.equal(session.stopExecution({ sessionId }).status, "stopping");
	} finally {
		await session.close();
	}
}

/** 验证 UI 原始通道与模型可见日志、输入审批和撤销相互独立 */
async function bindTrustedTerminal(): Promise<void> {
	const backend: FakeBackend = new FakeBackend();
	const intents: TExecutionIntent[] = [];
	const reports: IExecutionReport[] = [];
	/**
	 * 只批准一次启动，随后拒绝模型发起的输入操作
	 * @param request 会话提交的实际审批内容
	 */
	function approveHost(request: IHostApproval): ReturnType<THostApprover> {
		return Promise.resolve(request.action.kind === "launch" ? "once" : "deny");
	}

	/**
	 * 捕获会进入持久记录的 PTY 状态
	 * @param result 已确认的作业状态
	 */
	function recordReport(result: TRecordedExecutionResult): void {
		if ("inputMode" in result && result.inputMode === "pty") {
			reports.push(result);
		}
	}

	/**
	 * 观察会话记录收到的意图和后端结果
	 * @param intent 实际发起的作业操作
	 */
	function recordExecution(intent: TExecutionIntent): IRecordedExecution {
		intents.push(intent);
		return { finish: recordReport, settle: recordReport };
	}

	const session: ExecutionSession = new ExecutionSession({ backend, workspaceRoot, approveHost, recordExecution });
	const events: TTerminalEvent[] = [];
	/**
	 * 记录从可信界面收到的事件
	 * @param event 原始输出或连接结束
	 */
	function record(event: TTerminalEvent): void {
		events.push(event);
	}

	try {
		const pipe: string = sessionIdOf(await session.execCommand({
			command: "workspace", description: "工作区管道", inputMode: "pipe", yieldTimeMs: 0,
		}));
		assert.equal(session.attachTerminal(pipe, record), undefined);

		const result: TExecutionResult = await session.execCommand({
			command: "interactive", description: "宿主终端", inputMode: "pty", yieldTimeMs: 0,
		});
		const sessionId: string = sessionIdOf(result);
		assert.ok("output" in result);
		assert.deepEqual(result.output.chunks, [{ channel: "terminal", text: "已连接" }]);
		const first: IExecutionTerminal | undefined = session.attachTerminal(sessionId, record);
		assert.ok(first !== undefined);
		assert.deepEqual(events, [{ type: "output", bytes: Uint8Array.from(Buffer.from("\u001b[32m已连接\u001b[0m")) }]);
		assert.equal(session.attachTerminal(sessionId, record), undefined);
		assert.equal((await session.writeStdin({ sessionId, chars: "模型输入" })).status, "denied");

		const bytes: Uint8Array = Uint8Array.of(0xff, 0x1b);
		const write: Promise<void> = first.write(bytes);
		bytes.fill(0);
		await write;
		await first.resize(93, 33);
		await assert.rejects(first.resize(0, 33), /正整数/u);
		const process: FakeProcess | undefined = backend.processes.at(1);
		assert.ok(process !== undefined);
		assert.deepEqual(process.terminalInputs, [Uint8Array.of(0xff, 0x1b)]);
		assert.deepEqual(process.terminalSizes, [[93, 33]]);

		const delayed: Promise<void> = first.write("关闭面板前排队的输入");
		first.detach();
		await assert.rejects(delayed, { name: "AbortError" });
		const current: IExecutionTerminal | undefined = session.attachTerminal(sessionId, record);
		assert.ok(current !== undefined);
		const revoke: Promise<void> = session.revokeHost();
		assert.deepEqual(events.at(-1), { type: "closed" });
		await assert.rejects(current.write("已撤销"), { name: "AbortError" });
		await revoke;
		assert.equal(session.attachTerminal(sessionId, record), undefined);
		assert.equal((await session.writeStdin({ sessionId: pipe })).status, "running");
		assert.deepEqual(process.terminalInputs, [Uint8Array.of(0xff, 0x1b)]);
		assert.equal(intents.length, 2);
		assert.equal(intents[0]?.tool, "execCommand");
		assert.equal(intents[1]?.tool, "execCommand");
		assert.equal(reports.length, 2);
		assert.equal(reports[0]?.status, "running");
		assert.equal(reports[1]?.status, "stopped");
		assert.deepEqual(reports[0].output.chunks, []);
		assert.deepEqual(reports[1].output.chunks, []);
	} finally {
		await session.close();
	}
}

/** 验证并发宿主请求排队，撤销会阻止迟到的批准及尚未展示的请求 */
async function revokeQueuedApproval(): Promise<void> {
	const backend: FakeBackend = new FakeBackend();
	const displayed: IDeferred<undefined> = deferred<undefined>();
	const decision: IDeferred<Awaited<ReturnType<THostApprover>>> = deferred();
	const requests: IHostApproval[] = [];
	/**
	 * 暂停第一条审批以建立排队场景
	 * @param request 审批绑定的操作
	 */
	function approveHost(request: IHostApproval): ReturnType<THostApprover> {
		requests.push(request);
		displayed.resolve(undefined);
		return requests.length === 1 ? decision.promise : Promise.resolve("once");
	}

	const session: ExecutionSession = new ExecutionSession({ backend, workspaceRoot, approveHost });
	const command: string = "host";
	try {
		const first: Promise<TExecutionResult> = session.execCommand({
			command, description: "先提交", hostReason: "需要宿主", yieldTimeMs: 0,
		}, { toolCallId: "first" });
		await displayed.promise;
		const second: Promise<TExecutionResult> = session.execCommand({
			command, description: "后提交", hostReason: "需要宿主", yieldTimeMs: 0,
		}, { toolCallId: "second" });
		await setImmediate();
		assert.equal(requests.length, 1);
		await session.revokeHost();
		assert.equal((await first).status, "cancelled");
		assert.equal((await second).status, "cancelled");
		decision.resolve("session");
		await setImmediate();
		assert.equal(session.scope, "workspace");
		assert.equal(requests.length, 1);
		assert.deepEqual(backend.launches, []);
		const third: TExecutionResult = await session.execCommand({
			command, description: "重新申请", hostReason: "需要宿主", yieldTimeMs: 0,
		}, { toolCallId: "third" });
		assert.equal(third.status, "running");
		assert.equal(requests[1]?.toolCallId, "third");
	} finally {
		decision.resolve("deny");
		await session.close();
	}
}

/** 使用可信测试入口授予本会话权限 */
function approveSession(): ReturnType<THostApprover> {
	return Promise.resolve("session");
}

/** 撤销宿主权限时终止宿主进程，工作区进程跨越该操作继续存在 */
async function revokeRunningHost(): Promise<void> {
	const backend: FakeBackend = new FakeBackend();
	const session: ExecutionSession = new ExecutionSession({ backend, workspaceRoot, approveHost: approveSession });
	try {
		const workId: string = sessionIdOf(await session.execCommand({
			command: "work", description: "工作区", yieldTimeMs: 0,
		}));
		const hostId: string = sessionIdOf(await session.execCommand({
			command: "host", description: "宿主", hostReason: "需要宿主", yieldTimeMs: 0,
		}));
		assert.equal(session.scope, "host");
		const revoked: Promise<void> = session.revokeHost();
		assert.equal(session.scope, "workspace");
		await revoked;
		assert.equal((await session.writeStdin({ sessionId: hostId })).status, "stopped");
		assert.equal((await session.writeStdin({ sessionId: workId })).status, "running");
		assert.equal(backend.processes[0]?.stops, 0);
		assert.equal(backend.processes[1]?.stops, 1);
	} finally {
		await session.close();
	}

	assert.equal(backend.processes[0].stops, 1);
}

const config: IOpenAIConfig = {
	apiKey: "test-gateway-key", baseURL: "https://gateway.example.com/v1",
	modelName: "test-model", reasoningEffort: "medium",
};

/**
 * 用一个 SSE 块模拟该请求的工具调用或最终答复
 * @param delta 助手文本或函数调用形状
 * @param reason Chat Completions 结束原因
 */
function completion(delta: object, reason: string): Response {
	const chunk: object = {
		id: "execution-test", model: config.modelName, created: 1,
		choices: [{ index: 0, delta, finish_reason: reason }],
	};
	return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
		headers: { "Content-Type": "text/event-stream" },
	});
}

/**
 * 构造模型产生的单个 SDK 工具请求
 * @param name 注册的工具名
 * @param input 工具参数
 */
function toolCompletion(name: string, input: object): Response {
	return completion({
		role: "assistant",
		tool_calls: [{
			index: 0, id: name + "-test", type: "function",
			function: { name, arguments: JSON.stringify(input) },
		}],
	}, "tool_calls");
}

/** 丢弃测试中的流式文本，最终仍校验返回值 */
function discardToken(): void {}

/**
 * 通过真实 SDK 工具注册验证跨轮作业与独立会话隔离
 * @param context 隔离模型网络调用的测试上下文
 */
async function runAgentWithExecution(context: TestContext): Promise<void> {
	const backend: FakeBackend = new FakeBackend();
	const session: ExecutionSession = new ExecutionSession({ backend, workspaceRoot });
	const history: SessionHistory = new SessionHistory();
	const replies: Response[] = [
		toolCompletion("execCommand", { command: "git status", description: "查看变更", yieldTimeMs: 0 }),
		completion({ role: "assistant", content: "作业已交回" }, "stop"),
		toolCompletion("listExecutions", {}),
		completion({ role: "assistant", content: "仍在运行" }, "stop"),
		completion({ role: "assistant", content: "仍可对话" }, "stop"),
	];
	const requests: Request[] = [];
	/**
	 * 仅返回本测试预设的模型回复
	 * @param input 网关请求目标
	 * @param init 本步骤的模型输入
	 */
	function fetchModel(input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> {
		requests.push(new Request(input, init));
		const reply: Response | undefined = replies.shift();
		assert.ok(reply);
		return Promise.resolve(reply);
	}

	context.mock.method(globalThis, "fetch", fetchModel);
	const turn: AbortController = new AbortController();
	try {
		const first: IRunResult = await runAgent(config, history, "查看变更", {
			onToken: discardToken, executionSession: session, abortSignal: turn.signal,
		});
		assert.equal(first.text, "作业已交回");
		turn.abort();
		const second: IRunResult = await runAgent(config, history, "有什么作业？", {
			onToken: discardToken, executionSession: session,
		});
		assert.equal(second.text, "仍在运行");
		assert.equal(backend.launches.length, 1);
		const id: string | undefined = session.listExecutions()[0]?.sessionId;
		assert.ok(id !== undefined);
		const resultMessage: string | undefined = await requests.at(3)?.text();
		assert.ok(resultMessage !== undefined);
		assert.ok(resultMessage.includes("listExecutions-test"));
		assert.ok(resultMessage.includes(id));
		const plain: IRunResult = await runAgent(config, new SessionHistory(), "你好", { onToken: discardToken });
		assert.equal(plain.text, "仍可对话");
		const plainRequest: string | undefined = await requests.at(4)?.text();
		assert.ok(plainRequest !== undefined);
		assert.ok(!plainRequest.includes("\"name\":\"execCommand\""));
		assert.ok(!plainRequest.includes(id));
	} finally {
		await session.close();
	}
}

/**
 * 从真实模型请求验证等待期间没有多发请求，依赖查询在进程实际结算后才派发
 * @param context 隔离 Chat Completions 请求
 */
async function waitBeforeReading(context: TestContext): Promise<void> {
	const backend: FakeBackend = new FakeBackend();
	const session: ExecutionSession = new ExecutionSession({ backend, workspaceRoot });
	const waiting: IDeferred<undefined> = deferred<undefined>();
	const history: SessionHistory = new SessionHistory();
	const events: string[] = [];
	const requests: string[] = [];
	/**
	 * 记录模型工具的真实派发顺序
	 * @param event 调用或结算通知
	 */
	function onToolEvent(event: TToolEvent): void {
		events.push(`${event.toolName}=${event.type}`);
		if (event.toolName === "writeStdin" && event.type === "tool-call") {
			waiting.resolve(undefined);
		}
	}

	/**
	 * 发起命令，在下一步将等待和依赖读取放进同一批次
	 * @param input 网关请求地址
	 * @param init 实际发出的序列化内容
	 */
	async function fetchModel(input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> {
		requests.push(await new Request(input, init).text());
		if (requests.length === 1) {
			return toolCompletion("execCommand", { command: "build", description: "构建", yieldTimeMs: 0 });
		}

		if (requests.length === 2) {
			const sessionId: string | undefined = session.listExecutions()[0]?.sessionId;
			assert.ok(sessionId !== undefined);
			return completion({ role: "assistant", tool_calls: [
				{ index: 0, id: "wait", type: "function", function: {
					name: "writeStdin", arguments: JSON.stringify({ sessionId, waitForExit: true, waitMs: 65_000 }),
				} },
				{ index: 1, id: "read", type: "function", function: {
					name: "readFile", arguments: JSON.stringify({ path: "dist/index.js" }),
				} },
			] }, "tool_calls");
		}

		return completion({ role: "assistant", content: "已退出" }, "stop");
	}

	context.mock.method(globalThis, "fetch", fetchModel);
	try {
		const run: Promise<IRunResult> = runAgent(config, history, "编译并检查产物", {
			onToken: discardToken, executionSession: session, onToolEvent,
		});
		await Promise.race([waiting.promise, run]);
		await setImmediate();
		assert.equal(events.at(-1), "writeStdin=tool-call");
		assert.equal(requests.length, 2);
		assert.match(requests[0] ?? "", /callers.*neighboring tests/u);
		assert.match(requests[0] ?? "", /reuse existing code/u);
		assert.match(requests[1] ?? "", /nextAction.*waitForExit=true/u);
		backend.processes[0]?.exit(0);
		await run;
		assert.equal(requests.length, 3);
		assert.match(requests[2] ?? "", /exitCode.*0.*tool_call_id.*read/u);
		assert.deepEqual(events.slice(-3), [
			"writeStdin=tool-result", "readFile=tool-call", "readFile=tool-result",
		]);
		await runAgent(config, history, "只规划下一步", {
			onToken: discardToken, executionSession: session, planRoot: workspaceRoot,
		});
		assert.match(requests[3] ?? "", /neighboring tests.*Plan mode is read-only/u);
		assert.doesNotMatch(requests[3] ?? "", /reuse existing code|waitForExit=true|nextAction/u);
	} finally {
		await session.close();
	}
}

void test("runAgent 等待 writeStdin 结算后再读取依赖产物且期间不请求模型", waitBeforeReading);

/**
 * 验证消费模型流失败时取消尚未交回的命令
 * @param context 隔离模型网络调用的测试上下文
 */
async function cancelWhenConsumingFails(context: TestContext): Promise<void> {
	const backend: FakeBackend = new FakeBackend();
	const session: ExecutionSession = new ExecutionSession({ backend, workspaceRoot });
	/** 让模型请求一个仍在软等待窗口内的命令 */
	function fetchModel(): Promise<Response> {
		return Promise.resolve(toolCompletion("execCommand", {
			command: "long task", description: "在返回前取消",
		}));
	}

	/**
	 * 模拟调用者无法继续接收工具流
	 * @param event SDK 交给调用者的实时事件
	 */
	function rejectToolEvent(event: TToolEvent): void {
		assert.equal(event.type, "tool-call");
		throw new Error("工具事件消费失败");
	}

	context.mock.method(globalThis, "fetch", fetchModel);
	try {
		await assert.rejects(runAgent(config, new SessionHistory(), "请运行作业", {
			onToken: discardToken, onToolEvent: rejectToolEvent, executionSession: session,
		}), /模型请求失败/u);
		await setImmediate();
		assert.deepEqual(session.listExecutions(), []);
		for (const running of backend.processes) {
			assert.equal(running.stops, 1);
		}
	} finally {
		await session.close();
	}
}

void test("ExecutionSession 解析相对 cwd 并保留命令和 runCode 的原始内容", resolveCommands);
void test("ExecutionSession 缺少可信审批时拒绝 host 和 PTY 能力", denyWithoutApproval);
void test("ExecutionSession 入口关闭 PTY 时不展示宿主审批", denyDisabledTerminal);
void test("writeStdin 对一次性 host 作业单独审批，查询与停止仍可用", authorizeInputSeparately);
void test("ExecutionSession 分离可信 PTY 输入、模型审批和 VT 回放，撤销后立即关闭", bindTrustedTerminal);
void test("ExecutionSession 撤销 host 后阻止迟到的会话批准和排队请求", revokeQueuedApproval);
void test("ExecutionSession 收回 host 时回收对应进程并保留 workspace 作业", revokeRunningHost);
void test("runAgent 保持跨轮作业，独立的 SessionHistory 不携带其他会话的作业", runAgentWithExecution);
void test("runAgent 的工具事件回调失败时取消尚待交回的 execCommand", cancelWhenConsumingFails);
