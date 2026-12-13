import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
	existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import type { IHostApproval, THostApprover } from "../agent/execution/session.js";
import type {
	IExecutionBackend, IExecutionFailure, IExecutionTerminal, ILaunchRequest, IReadFileInput, IResolvePathRequest,
	IRunningProcess, TBackendExit, TBackendStart, TOutputChannel, TReadFileResult, TResolvedPath,
} from "../agent/execution/types.js";
import type { IFilePreview } from "../agent/sessions/filePreview.js";
import { SessionStore } from "../agent/sessions/store.js";
import { gitWorkspaceEnvironment, type ISessionWorkspace, readSessionWorkspace } from "../agent/sessions/workspace.js";
import { DEFAULT_TERMINAL_WINDOW_SIZE, TerminalWindowSettings } from "../terminalWindowSettings.js";
import type { IOpenAIConfig } from "../types.js";
import { ApprovalBroker, type IApprovalView, type TApprovalDecision } from "./approvals.js";
import { type ITerminalState, TerminalController } from "./controller.js";
import { readInputHistory } from "./inputHistory.js";

const config: IOpenAIConfig = {
	baseURL: "https://gateway.example.com/v1", apiKey: "test-key", modelName: "fake-model", reasoningEffort: "medium",
};

interface IDeferred<TValue> {
	/** 等待夹具显式完成的操作 */
	readonly promise: Promise<TValue>;
	/**
	 * 允许等待方继续执行
	 * @param value 操作结束时返回的值
	 */
	resolve(value: TValue): void;
}

/** 创建由测试控制结算时机的 Promise */
function deferred<TValue>(): IDeferred<TValue> {
	let settle: ((value: TValue) => void) | undefined;
	/**
	 * 保留让当前操作结束的回调
	 * @param finish Promise 提供的结算回调
	 */
	function capture(finish: (value: TValue) => void): void {
		settle = finish;
	}

	const promise: Promise<TValue> = new Promise(capture);
	assert.ok(settle);
	return { promise, resolve: settle };
}

/** 模拟不支持其他工具或已经完成的后台操作 */
function unavailable(): Promise<IExecutionFailure> {
	return Promise.resolve({ status: "unavailable", message: "此验证不读写文件。" });
}

/** 模拟已关闭的运行句柄 */
function done(): Promise<void> {
	return Promise.resolve();
}

/** 独立测试审批时无需通知界面 */
function ignoreApprovalChange(): void {}

/** 测试正在排队的输入时无需消费终端输出 */
function ignoreTerminalOutput(): void {}

/**
 * 根据工作区模拟解析宿主命令的运行目录
 * @param request 后端要求解析的目录
 */
function resolvePath(request: IResolvePathRequest): Promise<TResolvedPath> {
	return Promise.resolve({ status: "resolved", path: resolve(request.workspaceRoot, request.path) });
}

/**
 * 创建会留存启动范围的本地假后端
 * @param launches 用于断言只有批准的请求会实际启动
 * @param terminal 需要模拟输入队列时使用的 PTY 进程
 * @param exitCode 短命令实际报告给作业管理器的退出码
 */
function createBackend(
	launches: ILaunchRequest[], terminal?: IRunningProcess, exitCode: number = 0,
): IExecutionBackend {
	/**
	 * 启动短命令并返回一段有效的工具输出
	 * @param request 已经由执行会话确认的启动参数
	 * @param onOutput 工具输出的入口
	 */
	function start(
		request: ILaunchRequest, onOutput: (channel: TOutputChannel, bytes: Uint8Array) => void,
	): Promise<TBackendStart> {
		launches.push(request);
		onOutput("stdout", Buffer.from("本机测试输出"));
		if (request.inputMode === "pty" && terminal !== undefined) {
			return Promise.resolve({ status: "started", process: terminal });
		}

		return Promise.resolve({
			status: "started",
			process: {
				exited: Promise.resolve<TBackendExit>({ status: "exited", exitCode }),
				writeStdin: done, closeStdin: done, stop: done,
			},
		});
	}

	return {
		commands: { start },
		files: { listFiles: unavailable, readFile: unavailable, searchFiles: unavailable, preparePatch: unavailable },
		resolvePath,
	};
}

/**
 * 生成 OpenAI 兼容的一个终结流事件
 * @param delta 助手文本或工具调用的内容
 * @param reason 模型响应结束的原因
 */
function streamCompletion(delta: object, reason: string): Response {
	const chunk: object = {
		id: "unit", created: 1, model: config.modelName,
		choices: [{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: reason }],
	};
	return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
		headers: { "Content-Type": "text/event-stream" },
	});
}

/**
 * 让模型发出可在本轮获得宿主审批的命令
 * @param id 模拟网关生成的调用编号
 * @param inputMode 命令的输入形态
 */
function requestHost(id: string, inputMode: "none" | "pty" = "none"): Response {
	return streamCompletion({
		tool_calls: [{
			index: 0, id, type: "function",
			function: {
				name: "execCommand",
				arguments: JSON.stringify({
					command: "Write-Output '完整命令'", description: "测试", hostReason: "宿主验证", inputMode, yieldTimeMs: 0,
				}),
			},
		}],
	}, "tool_calls");
}

/**
 * 等待 SDK 工具调用抵达审批界面，考虑运行时的事件调度
 * @param controller 模型回合正在使用的控制器
 */
async function waitForApproval(controller: TerminalController): Promise<IApprovalView> {
	const signal: AbortSignal = AbortSignal.timeout(3_000);
	let approval: IApprovalView | undefined = controller.snapshot().approval;
	while (approval === undefined) {
		await delay(5, undefined, { signal });
		approval = controller.snapshot().approval;
	}

	return approval;
}

/** 露出完整操作内容，拒绝过期编号和重复按键 */
async function approvalsAreBoundToCurrentRequest(): Promise<void> {
	const broker: ApprovalBroker = new ApprovalBroker(tmpdir(), ignoreApprovalChange);
	const firstSignal: AbortController = new AbortController();
	const patch: string = "完整补丁\n" + "行".repeat(5000) + "\u001b[2J\u202e";
	const request: IHostApproval = {
		toolCallId: "patch-id", reason: "调整文本", action: { kind: "patch", paths: ["a.txt", "b.txt"], patch },
	};
	const first: ReturnType<THostApprover> = broker.request(request, firstSignal.signal);
	const original: IApprovalView | undefined = broker.active;
	assert.ok(original);
	assert.ok(original.text.includes("a.txt") && original.text.includes("b.txt"));
	assert.ok(original.text.includes("行".repeat(5000)));
	assert.ok(original.text.includes("\\u001b[2J\\u202e") && !original.text.includes("\u001b"));
	firstSignal.abort();
	assert.equal(await first, "deny");
	const second: ReturnType<THostApprover> = broker.request(request, new AbortController().signal);
	const pending: IApprovalView | undefined = broker.active;
	assert.ok(pending);
	assert.notEqual(pending.id, original.id);
	assert.equal(broker.decide(original.id, "session"), false);
	assert.equal(broker.decide(pending.id, "once"), true);
	assert.equal(broker.decide(pending.id, "session"), false);
	const decided: TApprovalDecision = await second;
	assert.equal(decided, "once");
}

/**
 * 实际走通 SDK 工具调用、人工批准及取消后的后续回合
 * @param context 用于复原网关替身的环境
 */
async function approveRealToolTurn(context: TestContext): Promise<void> {
	const original: string = process.cwd();
	const directory: string = mkdtempSync(join(tmpdir(), "nano-controller-"));
	const launches: ILaunchRequest[] = [];
	const requests: string[] = [];
	const inputs: (string | Uint8Array)[] = [];
	const resizeStarted: IDeferred<void> = deferred();
	const resizeDone: IDeferred<void> = deferred();
	const exit: IDeferred<TBackendExit> = deferred();

	/** 停止活动的假进程来结算测试会话 */
	function stopTerminal(): Promise<void> {
		exit.resolve({ status: "exited", exitCode: 0 });
		return Promise.resolve();
	}

	/** 在审批出现前占住作业输入队列 */
	function resizeTerminal(): Promise<void> {
		resizeStarted.resolve();
		return resizeDone.promise;
	}

	/**
	 * 记录已实际送达作业的终端输入
	 * @param chars 键盘或终端回应的原始输入
	 */
	function writeTerminal(chars: string | Uint8Array): Promise<void> {
		inputs.push(chars);
		return Promise.resolve();
	}

	const processHandle: IRunningProcess = {
		exited: exit.promise, writeStdin: done, closeStdin: done, stop: stopTerminal, writeTerminal, resizeTerminal,
	};
	/**
	 * 依次发出获准工具调用、其回合答复、取消的调用和后续答复
	 * @param input 网关端点
	 * @param init 请求参数和模型历史
	 */
	async function mockFetch(input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> {
		const request: Request = new Request(input, init);
		assert.equal(request.url, `${config.baseURL}/chat/completions`);
		requests.push(await request.text());
		switch (requests.length) {
			case 1:
				return requestHost("approved-tool", "pty");
			case 2:
				return streamCompletion({ content: "获准后完成" }, "stop");
			case 3:
				return requestHost("cancelled-tool");
			case 4:
				return streamCompletion({ content: "继续对话" }, "stop");
			case 5:
				return requestHost("close-tool");
		}

		throw new Error("出现未预期的模型请求。");
	}

	context.mock.method(globalThis, "fetch", mockFetch);
	process.chdir(directory);
	const controller: TerminalController = new TerminalController(
		config, directory, "workspace", createBackend(launches, processHandle),
	);
	try {
		await controller.submit("/permissions");
		assert.equal(controller.snapshot().permissionStatus, "当前写入范围为 workspace · 区外写入及交互终端等宿主操作需审批");
		const approved: Promise<void> = controller.submit("先运行");
		const first: IApprovalView = await waitForApproval(controller);
		assert.equal(first.request.toolCallId, "approved-tool");
		assert.ok(first.text.includes("Write-Output '完整命令'"));
		await controller.submit("这条输入应被屏蔽");
		assert.equal(launches.length, 0);
		assert.equal(controller.decideApproval(first.id, "once"), true);
		await approved;
		assert.equal(launches.length, 1);
		assert.equal(launches[0]?.scope, "host");
		const finished: ITerminalState = controller.snapshot();
		assert.equal(finished.scope, "workspace");
		assert.equal(finished.messages.at(-1)?.role, "assistant");
		const started: ITerminalState["messages"][number] | undefined = finished.messages.at(-2);
		assert.ok(started?.role === "tool");
		assert.equal(started.status, "已启动");
		assert.equal(started.exitCode, undefined);
		const job: ITerminalState["jobs"][number] | undefined = finished.jobs.at(0);
		assert.ok(job);
		assert.equal(
			controller.snapshot().permissionStatus,
			"当前写入范围为 workspace · 区外写入及交互终端等宿主操作需审批 · /permissions workspace 回收宿主作业",
		);
		const terminal: IExecutionTerminal | undefined = controller.attachTerminal(job.sessionId, ignoreTerminalOutput);
		assert.ok(terminal);
		const resize: Promise<void> = terminal.resize(80, 24);
		await resizeStarted.promise;
		const queued: Promise<void> = terminal.write("审批前排队的输入");
		const rejected: Promise<void> = assert.rejects(queued, { name: "AbortError" });

		const cancelled: Promise<void> = controller.submit("取消本轮");
		const second: IApprovalView = await waitForApproval(controller);
		assert.equal(second.request.toolCallId, "cancelled-tool");
		assert.equal(controller.decideApproval(first.id, "session"), false);
		const blocked: Promise<void> = terminal.write("审批中的输入");
		controller.cancelTurn();
		await cancelled;
		// 即使审批结束后队列才继续，也不能重新放行旧键盘数据
		resizeDone.resolve();
		await Promise.all([resize, rejected, blocked]);
		await terminal.write("审批结束后的输入");
		assert.deepEqual(inputs, ["审批结束后的输入"]);
		assert.equal(launches.length, 1);
		assert.equal(controller.snapshot().approval, undefined);
		assert.equal(controller.snapshot().messages.at(-1)?.role, "cancelled");
		const unresolved: ITerminalState["messages"][number] | undefined = controller.snapshot().messages.at(-2);
		assert.ok(unresolved?.role === "tool");
		assert.equal(unresolved.status, "待核实");

		await controller.submit("后续对话");
		assert.equal(requests.length, 4);
		assert.equal(requests[3]?.includes("获准后完成"), true);
		assert.equal(requests[3].includes("取消本轮"), false);
		assert.deepEqual(readInputHistory(), ["先运行", "取消本轮", "后续对话"]);
		await controller.submit("/permissions workspace");
		assert.equal(controller.snapshot().scope, "workspace");
		assert.equal(controller.snapshot().jobs.at(0)?.status, "stopped");
		await controller.submit("/permissions");
		assert.equal(controller.snapshot().permissionStatus, "当前写入范围为 workspace · 区外写入及交互终端等宿主操作需审批");
		const closing: Promise<void> = controller.submit("等待关闭");
		await waitForApproval(controller);
		await controller.close();
		assert.equal(controller.snapshot().streamingText, undefined);
		assert.equal(controller.snapshot().approval, undefined);
		assert.equal(launches.length, 1);
		await closing;
	} finally {
		resizeDone.resolve();
		await controller.close();
		process.chdir(original);
		rmSync(join(directory, ".nano-cli-agent-history.jsonl"), { force: true });
		rmdirSync(directory);
	}
}

/**
 * 用真实 SDK 调用和假后端退出码核对成功和失败的命令标题
 * @param context 用于恢复网关替身的测试上下文
 */
async function commandOutcomes(context: TestContext): Promise<void> {
	const original: string = process.cwd();
	const directory: string = mkdtempSync(join(tmpdir(), "nano-command-outcomes-"));
	let requests: number = 0;

	/** 让 SDK 正常收到每次工具结果并继续返回助手答复 */
	function mockFetch(): Promise<Response> {
		requests++;
		return Promise.resolve(requests % 2 === 0 ? streamCompletion({ content: "步骤结束" }, "stop") : streamCompletion({
			tool_calls: [{
				index: 0, id: `command-${String(requests)}`, type: "function",
				function: { name: "execCommand", arguments: "{\"command\":\"verify\",\"description\":\"验证\"}" },
			}],
		}, "tool_calls"));
	}

	context.mock.method(globalThis, "fetch", mockFetch);
	process.chdir(directory);
	try {
		for (const [code, status] of [[0, "通过"], [7, "失败"]] as const) {
			const controller: TerminalController =
				new TerminalController(config, directory, "workspace", createBackend([], undefined, code));
			try {
				await controller.submit("验证步骤");
				const result: ITerminalState["messages"][number] | undefined = controller.snapshot().messages.at(-2);
				assert.ok(result?.role === "tool");
				assert.equal(result.status, status);
				assert.equal(result.exitCode, code);
			} finally {
				await controller.close();
			}
		}
	} finally {
		process.chdir(original);
		rmSync(directory, { recursive: true, force: true });
	}
}

/** 只用本地控制命令收回宿主权限和退出 */
async function handleLocalActions(): Promise<void> {
	const controller: TerminalController = new TerminalController({ ...config, apiKey: " " }, process.cwd(), "host");
	try {
		assert.equal(controller.snapshot().gatewayConfigured, false);
		await controller.submit("/permissions host");
		assert.equal(controller.snapshot().scope, "host");
		await controller.submit("/permissions workspace");
		assert.equal(controller.snapshot().scope, "workspace");
		assert.match(controller.snapshot().permissionStatus ?? "", /宿主权限已收回/u);
		assert.deepEqual(controller.snapshot().messages, []);
		await controller.submit("quit");
		assert.equal(controller.snapshot().exitRequested, true);
	} finally {
		await controller.close();
	}
}

/** 无参 /permissions 报告当前范围，撤权命令仍可切换到 workspace */
async function reportWriteScope(): Promise<void> {
	const controller: TerminalController = new TerminalController(config, process.cwd(), "host");
	try {
		await controller.submit("/permissions");
		assert.equal(
			controller.snapshot().permissionStatus,
			"当前写入范围为 host（按当前系统账户权限执行） · /permissions workspace 恢复工作区限制",
		);
		assert.equal(controller.snapshot().scope, "host");

		await controller.submit("/permissions workspace");
		assert.equal(controller.snapshot().scope, "workspace");
		assert.equal(controller.snapshot().permissionStatus, "当前写入范围为 workspace，宿主权限已收回。");

		await controller.submit("/permissions");
		assert.equal(
			controller.snapshot().permissionStatus, "当前写入范围为 workspace · 区外写入及交互终端等宿主操作需审批",
		);
		assert.equal(controller.snapshot().scope, "workspace");
		await controller.submit("/permissions workspace");
		assert.equal(controller.snapshot().permissionStatus, "当前写入范围为 workspace · 区外写入及交互终端等宿主操作需审批");
		assert.deepEqual(controller.snapshot().messages, []);
	} finally {
		await controller.close();
	}
}

/** 只浏览界面、查看权限或重复新建时，不产生持久化会话目录 */
async function leaveBlankSessionsUnwritten(): Promise<void> {
	const directory: string = mkdtempSync(join(tmpdir(), "nca-empty-session-"));
	const stateDirectory: string = join(directory, "state");
	const controller: TerminalController = new TerminalController(
		config, directory, "workspace", undefined, new SessionStore(stateDirectory),
	);
	try {
		await controller.initialize();
		assert.equal(controller.snapshot().gitWorkspace, undefined);
		await controller.submit("/permissions");
		await controller.submit("/new");
		await controller.submit("   ");
		await controller.submit("/new");
		await controller.submit("/resume");
		assert.deepEqual(controller.snapshot().sessionPicker, []);
		assert.equal(controller.snapshot().sessionId, undefined);
		assert.equal(existsSync(stateDirectory), false);
	} finally {
		try {
			await controller.close();
			assert.equal(existsSync(stateDirectory), false);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	}
}

/**
 * 用两个终端控制器验证同一工作区的会话列表、只读和切换后的实际请求
 * @param context 隔离模型网关和测试断言
 */
async function switchPersistentSessions(context: TestContext): Promise<void> {
	const original: string = process.cwd();
	const directory: string = mkdtempSync(join(tmpdir(), "nca-session-controller-"));
	const stateDirectory: string = join(directory, "state");
	const store: SessionStore = new SessionStore(stateDirectory);
	const requests: string[] = [];
	/**
	 * 保存实际发送到网关的消息并返回确定性结果
	 * @param input 网关目标地址
	 * @param init OpenAI SDK 组装的 HTTP 请求
	 */
	function mockFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
		const body: BodyInit | undefined = init?.body ?? undefined;
		const url: string = input instanceof Request ? input.url : String(input);
		assert.ok(typeof body === "string", `缺少网关请求 ${url} 的正文`);
		requests.push(body);
		return Promise.resolve(streamCompletion({ content: "会话试验答复" }, "stop"));
	}

	context.mock.method(globalThis, "fetch", mockFetch);
	process.chdir(directory);
	const first: TerminalController = new TerminalController(config, directory, "host", undefined, store);
	const second: TerminalController = new TerminalController(config, directory, "workspace", undefined, store);
	try {
		await first.initialize();
		assert.equal(first.snapshot().sessionId, undefined);
		assert.equal(existsSync(stateDirectory), false);
		await first.submit("第一段独立会话");
		const id: string | undefined = first.snapshot().sessionId;
		assert.ok(id !== undefined);
		assert.equal(first.snapshot().scope, "host");
		assert.equal(requests.length, 1);

		await second.initialize("list");
		assert.equal(second.snapshot().sessionPicker?.[0]?.id, id);
		assert.equal(second.snapshot().sessionPicker?.[0]?.title, "第一段独立会话");
		await second.submit(`/resume ${id}`);
		assert.equal(second.snapshot().sessionReadOnly, true);
		await second.submit("只读会话里的请求");
		assert.equal(requests.length, 1);
		assert.equal(second.snapshot().messages.at(-1)?.role, "assistant");

		await first.submit("/new");
		assert.equal(first.snapshot().sessionId, undefined);
		assert.deepEqual(readdirSync(stateDirectory), [id]);
		assert.equal(first.snapshot().scope, "workspace");
		assert.deepEqual(first.snapshot().messages, []);
		await second.submit(`/resume ${id}`);
		assert.equal(second.snapshot().sessionReadOnly, false);
		assert.equal(second.snapshot().scope, "workspace");
		assert.equal(requests.length, 1);
		await second.submit("恢复后继续");
		assert.equal(requests.length, 2);
		assert.match(requests[1] ?? "", /第一段独立会话.*会话试验答复.*恢复后继续/u);
	} finally {
		await Promise.all([first.close(), second.close()]);
		process.chdir(original);
		rmSync(directory, { recursive: true, force: true });
	}
}

/**
 * 在临时工作树创建一个空提交，后续按需切换到相同 HEAD 的其他分支
 * @param directory 隔离的临时目录
 * @param branch 初始分支名
 */
function createGitFixture(directory: string, branch: string): (...args: string[]) => string {
	/**
	 * 在临时目录运行 Git 且使用每次调用的配置
	 * @param args Git 子命令及参数
	 */
	function git(...args: string[]): string {
		return execFileSync("git", ["-c", "core.hooksPath=disabled-test-hooks", ...args], {
			cwd: directory, env: gitWorkspaceEnvironment(), encoding: "utf8", windowsHide: true,
		}).trim();
	}

	git("init", `--initial-branch=${branch}`, "--quiet");
	git(
		"-c", "user.name=nca-test", "-c", "user.email=test@example.invalid",
		"commit", "--no-gpg-sign", "--allow-empty", "--quiet", "-m", "fixture",
	);
	return git;
}

/**
 * 从 Git 工作树初始化欢迎页，切换分支及分离 HEAD 后刷新本地状态
 * @param context 用确定性响应隔离第一次发送的模型请求
 */
async function refreshWelcomeRevision(context: TestContext): Promise<void> {
	const original: string = process.cwd();
	const directory: string = mkdtempSync(join(tmpdir(), "nca-welcome-git-"));
	const stateDirectory: string = join(directory, "state");
	const controller: TerminalController = new TerminalController(
		config, directory, "workspace", undefined, new SessionStore(stateDirectory),
	);

	/** 用假网关完成首轮应答，以便从持久化会话回到欢迎页 */
	function mockFetch(): Promise<Response> {
		return Promise.resolve(streamCompletion({ content: "已启动会话" }, "stop"));
	}

	context.mock.method(globalThis, "fetch", mockFetch);
	process.chdir(directory);
	try {
		const git: (...args: string[]) => string = createGitFixture(directory, "welcome-main");
		const head: string = git("rev-parse", "HEAD");
		await controller.initialize();
		assert.deepEqual(controller.snapshot().gitWorkspace, { branch: "welcome-main", head });
		assert.equal(controller.snapshot().gatewayConfigured, true);
		assert.equal(existsSync(stateDirectory), false);

		await controller.submit("开始测试会话");
		const sessionId: string | undefined = controller.snapshot().sessionId;
		assert.ok(sessionId !== undefined);
		git("checkout", "-b", "welcome-next", "--quiet");
		await controller.submit("/new");
		assert.deepEqual(controller.snapshot().gitWorkspace, { branch: "welcome-next", head });
		assert.equal(controller.snapshot().sessionId, undefined);
		assert.deepEqual(readdirSync(stateDirectory), [sessionId]);

		git("checkout", "--detach", "--quiet", "HEAD");
		await controller.submit("/new");
		assert.deepEqual(controller.snapshot().gitWorkspace, { head });
		assert.deepEqual(readdirSync(stateDirectory), [sessionId]);
	} finally {
		await controller.close();
		process.chdir(original);
		rmSync(directory, { recursive: true, force: true });
	}
}

const gitAvailable: boolean = spawnSync("git", ["--version"], { stdio: "ignore", windowsHide: true }).status === 0;

/**
 * 校验预览读取前后的工作树身份，慢请求和过期审阅入口都不能带回错误分支的内容
 * @param context 拦截意外的网关请求
 */
async function previewAcrossBranches(context: TestContext): Promise<void> {
	const root: string = realpathSync.native(mkdtempSync(join(tmpdir(), "nca-preview-git-")));
	const state: string = join(root, "state");
	const path: string = "参考 文档.md";
	const entered: IDeferred<void> = deferred();
	const release: IDeferred<void> = deferred();
	const signal: AbortSignal = new AbortController().signal;
	const launches: ILaunchRequest[] = [];
	let reads: number = 0;
	let requests: number = 0;
	/** 即使预览错误触发模型调用也不访问网络 */
	function mockGateway(): Promise<Response> {
		requests++;
		return Promise.resolve(streamCompletion({ content: "意外调用" }, "stop"));
	}

	/**
	 * 在首次读取完成后暂停返回，为分支切换留出确定的时间点
	 * @param input 后端收到的已解析路径
	 */
	async function readFile(input: IReadFileInput): Promise<TReadFileResult> {
		const text: string = readFileSync(input.path, "utf8");
		reads++;
		if (reads === 1) {
			entered.resolve();
			await release.promise;
		}

		return { status: "ok", path: input.path, lines: [{ line: 1, text }] };
	}

	context.mock.method(globalThis, "fetch", mockGateway);
	const backend: IExecutionBackend = createBackend(launches);
	const controller: TerminalController = new TerminalController(config, root, "workspace", {
		...backend, files: { ...backend.files, readFile },
	}, new SessionStore(state));
	try {
		const git: (...args: string[]) => string = createGitFixture(root, "preview-main");
		writeFileSync(join(root, path), "旧内容");
		await controller.initialize();
		const before: ITerminalState = controller.snapshot();
		const origin: ISessionWorkspace = await readSessionWorkspace(root);
		assert.equal(origin.branch, "preview-main");
		const slow: Promise<IFilePreview> = controller.readFilePreview(path, signal);
		await Promise.race([entered.promise, slow]);
		git("checkout", "-b", "preview-next", "--quiet");
		assert.equal(git("rev-parse", "HEAD"), origin.head);
		writeFileSync(join(root, path), "新内容");
		release.resolve();
		await assert.rejects(slow, /工作树或分支已变化/u);

		// 上一分支的工作树选中项应在打开新文件之前被拒绝
		await assert.rejects(controller.readFilePreview(path, signal, origin), /工作树或分支已变化/u);
		assert.equal(reads, 1);
		const current: ISessionWorkspace = await readSessionWorkspace(root);
		assert.equal((await controller.readFilePreview(path, signal, current)).text, "新内容");
		writeFileSync(join(root, path), "刷新后");
		assert.equal((await controller.readFilePreview(path, signal)).text, "刷新后");
		assert.equal(reads, 3);
		assert.deepEqual(controller.snapshot(), before);
		assert.deepEqual(launches, []);
		assert.equal(requests, 0);
		assert.equal(existsSync(state), false);
	} finally {
		release.resolve();
		await controller.close();
		rmSync(root, { recursive: true, force: true });
	}
}

/**
 * 通过纯本地 Plan 会话检查最近项目切换、归档和权限隔离
 * @param context 模拟项目列表绘制后目标会话已被外部移除
 */
async function switchRecentProject(context: TestContext): Promise<void> {
	const directory: string = realpathSync.native(mkdtempSync(join(tmpdir(), "nca-recent-projects-")));
	const alpha: string = join(directory, "alpha");
	const beta: string = join(directory, "beta working tree");
	mkdirSync(alpha);
	mkdirSync(beta);
	const store: SessionStore = new SessionStore(join(directory, "state"));
	const first: TerminalController = new TerminalController(config, alpha, "host", undefined, store);
	const second: TerminalController = new TerminalController(config, beta, "workspace", undefined, store);
	try {
		await first.submit("/plan");
		const firstId: string | undefined = first.snapshot().sessionId;
		assert.ok(firstId !== undefined);
		assert.equal(existsSync(join(alpha, ".nano-cli-agent-history.jsonl")), false);
		await first.submit("/rename 同名会话");
		await second.submit("/plan");
		const secondId: string | undefined = second.snapshot().sessionId;
		assert.ok(secondId !== undefined);
		await second.submit("/rename 同名会话");
		await second.submit("/archive");
		assert.equal(second.snapshot().sessionId, undefined);
		await first.submit("/projects");
		const choice: ITerminalState["choice"] = first.snapshot().choice;
		assert.ok(choice);
		assert.equal(choice.projectRoot, alpha);
		const project: number = choice.options.indexOf(beta);
		assert.notEqual(project, -1);
		first.dismissChoice(choice.id);
		await first.submit("/projects");
		await first.choose(choice.id, project);
		assert.equal(first.snapshot().workspaceRoot, alpha);
		assert.equal(first.snapshot().sessionId, firstId);
		const current: ITerminalState["choice"] = first.snapshot().choice;
		assert.ok(current);
		/** 项目仍在磁盘上，但该执行根已查不到任何会话 */
		function missingSessions(): Promise<never[]> {
			return Promise.resolve([]);
		}

		context.mock.method(store, "list", missingSessions, { times: 1 });
		await first.choose(current.id, current.options.indexOf(beta));
		assert.equal(first.snapshot().workspaceRoot, alpha);
		assert.equal(first.snapshot().sessionId, firstId);
		assert.match(first.snapshot().sessionNotice ?? "", /已无可用会话/u);
		await first.submit("/projects");
		const refreshed: ITerminalState["choice"] = first.snapshot().choice;
		assert.ok(refreshed);
		await first.choose(refreshed.id, refreshed.options.indexOf(beta));
		assert.equal(first.snapshot().workspaceRoot, beta);
		assert.equal(first.snapshot().scope, "workspace");
		assert.equal(first.snapshot().planning, false);
		const sessions: ITerminalState["sessionPicker"] = first.snapshot().sessionPicker;
		assert.equal(sessions?.length, 1);
		assert.partialDeepStrictEqual(sessions[0], { id: secondId, title: "同名会话", archived: true });
		await first.submit(`/resume ${firstId}`);
		assert.match(first.snapshot().sessionNotice ?? "", /不属于当前执行根/u);
		const unarchive: Promise<void> = first.unarchiveSession(secondId);
		first.dismissSessionPicker();
		await unarchive;
		assert.equal(first.snapshot().sessionPicker, undefined);
		await first.submit("/resume");
		assert.notEqual(first.snapshot().sessionPicker?.[0]?.archived, true);
		await first.submit(`/resume ${secondId}`);
		assert.equal(first.snapshot().sessionId, secondId);
		assert.equal(first.snapshot().planning, true);
	} finally {
		await Promise.all([first.close(), second.close()]);
		rmSync(directory, { recursive: true, force: true });
	}
}

/**
 * 验证设置能为下次启动保存尺寸、拒绝无效输入并恢复默认
 * @param context 模拟窗口设置文件无法读取
 */
async function configureStandaloneWindow(context: TestContext): Promise<void> {
	const directory: string = mkdtempSync(join(tmpdir(), "nca-window-settings-"));
	const path: string = join(directory, "user", "window.json");
	const settings: TerminalWindowSettings = new TerminalWindowSettings(path);
	const controller: TerminalController = new TerminalController(
		config, directory, "workspace", undefined, undefined, undefined, settings,
	);
	/** 模拟只在读取用户尺寸时遇到文件系统错误 */
	function failRead(): Promise<never> {
		return Promise.reject(new Error("模拟尺寸文件无法读取"));
	}

	try {
		await controller.submit("/settings");
		const dashboard: ITerminalState["choice"] = controller.snapshot().choice;
		assert.ok(dashboard);
		const windowIndex: number = dashboard.options.indexOf("独立窗口");
		assert.notEqual(windowIndex, -1);
		await controller.choose(dashboard.id, windowIndex);
		const initial: ITerminalState["choice"] = controller.snapshot().choice;
		assert.ok(initial);
		assert.match(initial.text ?? "", /80 列 × 23 行/u);
		await controller.choose(initial.id, initial.options.indexOf("修改独立窗口尺寸"));
		const editor: ITerminalState["choice"] = controller.snapshot().choice;
		assert.ok(editor?.freeTextIndex !== undefined);
		assert.equal(editor.menu?.editValue, "80x23");
		await controller.choose(editor.id, editor.freeTextIndex, "100×30");
		assert.deepEqual(await new TerminalWindowSettings(path).read(), { columns: 100, rows: 30 });

		const saved: ITerminalState["choice"] = controller.snapshot().choice;
		assert.ok(saved);
		assert.match(saved.text ?? "", /100 列 × 30 行/u);
		await controller.choose(saved.id, saved.options.indexOf("修改独立窗口尺寸"));
		const secondEditor: ITerminalState["choice"] = controller.snapshot().choice;
		assert.ok(secondEditor?.freeTextIndex !== undefined);
		await controller.choose(secondEditor.id, secondEditor.freeTextIndex, "0x42");
		assert.deepEqual(await settings.read(), { columns: 100, rows: 30 });

		const invalid: ITerminalState["choice"] = controller.snapshot().choice;
		assert.ok(invalid);
		assert.equal(invalid.menu?.editValue, "0x42");
		assert.match(invalid.menu.notice ?? "", /请输入列数 × 行数/u);
		controller.dismissChoice(invalid.id);
		const returnToWindow: ITerminalState["choice"] = controller.snapshot().choice;
		assert.ok(returnToWindow);
		const reset: number = returnToWindow.options.indexOf("恢复默认尺寸");
		assert.notEqual(reset, -1);
		await controller.choose(returnToWindow.id, reset);
		assert.deepEqual(await settings.read(), DEFAULT_TERMINAL_WINDOW_SIZE);
		assert.match(controller.snapshot().choice?.text ?? "", /80 列 × 23 行/u);

		context.mock.method(settings, "read", failRead, { times: 1 });
		await controller.submit("/settings");
		const home: ITerminalState["choice"] = controller.snapshot().choice;
		assert.ok(home);
		await controller.choose(home.id, windowIndex);
		const unreadable: ITerminalState["choice"] = controller.snapshot().choice;
		assert.ok(unreadable);
		assert.match(unreadable.menu?.notice ?? "", /无法读取独立窗口尺寸/u);
		assert.match(unreadable.text ?? "", /80 列 × 23 行/u);
		assert.ok(unreadable.options.includes("恢复默认尺寸"));
	} finally {
		await controller.close();
		rmSync(directory, { recursive: true, force: true });
	}
}

void test("ApprovalBroker 展示完整补丁并拒绝已取消或用过的审批 ID", approvalsAreBoundToCurrentRequest);
void test("TerminalController 只执行获准的 host 工具，取消审批后恢复且不补发 PTY 输入", approveRealToolTurn);
void test("TerminalController 按 execCommand 的退出码显示通过或失败", commandOutcomes);
void test("TerminalController 在本地处理 /permissions workspace 和 quit", handleLocalActions);
void test("TerminalController 的无参 /permissions 报告当前写入范围且不影响撤权命令", reportWriteScope);
void test("TerminalController 打开后只使用 /new 和其他本地命令时不创建会话日志", leaveBlankSessionsUnwritten);
void test("TerminalController 用 /new 与 /resume 切换持久化会话并保护双开时的只读状态", switchPersistentSessions);
void test("TerminalController 从 /projects 切换执行根并恢复归档会话，旧 host 权限不随会话移动", switchRecentProject);
void test("/settings 保存有效独立窗口尺寸，拒绝无效输入并恢复默认值", configureStandaloneWindow);
void test("TerminalController 启动即读取 Git branch，并在 /new 后刷新分支和分离 HEAD", {
	skip: !gitAvailable,
}, refreshWelcomeRevision);
void test("TerminalController.readFilePreview 切到相同 HEAD 的新分支时丢弃慢读取，刷新不提交会话", {
	skip: !gitAvailable,
}, previewAcrossBranches);

/**
 * 观察一次进程结算后原命令行的变更，避免将进程退出竞态当作渲染时序
 * @param controller 正在监听后台作业的真实会话
 * @param row 启动时已占据的消息位置
 * @param code 预期退出码
 */
async function waitForExitRow(controller: TerminalController, row: number, code: number): Promise<void> {
	const signal: AbortSignal = AbortSignal.timeout(3_000);
	for (;;) {
		const item: ITerminalState["messages"][number] | undefined = controller.snapshot().messages[row];
		assert.ok(item?.role === "tool");
		if (item.exitCode === code) {
			assert.equal(item.status, code === 0 ? "通过" : "失败");
			return;
		}

		await delay(5, undefined, { signal });
	}
}

/**
 * 两次模型调用复用同一 toolCallId，作业逆序结算，第一条跨轮延迟到达
 * @param context 仅当前用例替换网关
 */
async function reverseSettlements(context: TestContext): Promise<void> {
	const directory: string = realpathSync(mkdtempSync(join(tmpdir(), "nano-reverse-")));
	const store: SessionStore = new SessionStore(join(directory, "state"));
	const first: IDeferred<TBackendExit> = deferred();
	const second: IDeferred<TBackendExit> = deferred();
	const next: IDeferred<Response> = deferred();
	const entered: IDeferred<void> = deferred();
	const requests: string[] = [];
	const launches: string[] = [];
	/**
	 * 由用例分别控制两个命令退出，不启动真实子进程
	 * @param request 调度器实际发给后端的启动参数
	 */
	function start(request: ILaunchRequest): Promise<TBackendStart> {
		assert.equal(request.action.kind, "command");
		launches.push(request.action.command);
		const exited: Promise<TBackendExit> = launches.length === 1 ? first.promise : second.promise;
		return Promise.resolve({ status: "started", process: { exited, writeStdin: done, closeStdin: done, stop: done } });
	}

	/**
	 * 前两步分别启动作业，第二轮等待第一条作业退出
	 * @param input 网关请求
	 * @param init 已序列化的模型输入
	 */
	function mockGateway(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
		assert.ok(typeof init?.body === "string", input instanceof Request ? input.url : String(input));
		requests.push(init.body);
		if (requests.length <= 2) {
			const command: string = requests.length === 1 ? "slow-check" : "fast-check";
			return Promise.resolve(streamCompletion({ tool_calls: [{
				index: 0, id: "reused", type: "function", function: {
					name: "execCommand", arguments: JSON.stringify({ command, description: command, yieldTimeMs: 0 }),
				},
			}] }, "tool_calls"));
		}

		if (requests.length === 4) {
			entered.resolve();
			return next.promise;
		}

		return Promise.resolve(streamCompletion({ content: "结束本轮" }, "stop"));
	}

	context.mock.method(globalThis, "fetch", mockGateway);
	const backend: IExecutionBackend = { ...createBackend([]), commands: { start } };
	const app: TerminalController = new TerminalController(config, directory, "workspace", backend, store);
	const resumed: TerminalController = new TerminalController(config, directory, "workspace", backend, store);
	try {
		await app.submit("并行运行两条独立命令");
		assert.deepEqual(launches, ["slow-check", "fast-check"]);
		const initial: ITerminalState = app.snapshot();
		assert.equal(initial.messages.length, 4);
		assert.partialDeepStrictEqual(initial.messages[1], { status: "已启动", target: "slow-check" });
		assert.partialDeepStrictEqual(initial.messages[2], { status: "已启动", target: "fast-check" });
		second.resolve({ status: "exited", exitCode: 0 });
		await waitForExitRow(app, 2, 0);
		assert.equal(app.snapshot().messages[1], initial.messages[1]);
		assert.equal(requests.length, 3);

		const turn: Promise<void> = app.submit("第二轮只看状态");
		await Promise.race([entered.promise, turn]);
		assert.equal(requests.length, 4);
		const before: ITerminalState = app.snapshot();
		assert.equal(before.messages.length, 5);
		first.resolve({ status: "exited", exitCode: 7 });
		await waitForExitRow(app, 1, 7);
		assert.equal(app.snapshot().messages[2], before.messages[2]);
		assert.equal(app.snapshot().messages[4], before.messages[4]);
		assert.equal(requests.length, 4);
		next.resolve(streamCompletion({ content: "本轮已收到快任务" }, "stop"));
		await turn;
		const completed: ITerminalState = app.snapshot();
		const id: string | undefined = completed.sessionId;
		assert.ok(id !== undefined);
		assert.equal(completed.messages.length, 6);
		await app.close();
		await resumed.initialize({ id });
		assert.deepEqual(resumed.snapshot().messages, completed.messages);
		assert.equal(requests.length, 4);

		await resumed.submit("检查晚到的结果");
		await resumed.submit("继续");
		assert.equal(requests.length, 6);
		assert.match(requests[3] ?? "", /Background jobs have settled[^]*?fast-check/u);
		assert.match(requests[4] ?? "", /Background jobs have settled[^]*?slow-check[^]*?exitCode\\?":7/u);
		assert.doesNotMatch(requests[5] ?? "", /Background jobs have settled/u);
		assert.equal(launches.length, 2);
	} finally {
		first.resolve({ status: "exited", exitCode: 7 });
		second.resolve({ status: "exited", exitCode: 0 });
		next.resolve(streamCompletion({ content: "结束" }, "stop"));
		await app.close();
		await resumed.close();
		rmSync(directory, { recursive: true, force: true });
	}
}

void test("TerminalController 跨轮逆序结算时只更新对应命令行，resume 后一次通知非零退出", reverseSettlements);
