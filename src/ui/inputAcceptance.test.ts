import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { SessionRuntime, type TInputDecision, type TRuntimeEvent } from "../agent/sessions/runtime.js";
import {
	type ISessionJournal, type ISessionWorkspace, SessionStore, type TSessionEventData,
} from "../agent/sessions/store.js";
import type { IOpenAIConfig } from "../types.js";
import { type IModelInput, type ITerminalState, TerminalController } from "./controller.js";
import { readInputHistory } from "./inputHistory.js";

const config: IOpenAIConfig = {
	apiKey: "fixture-key", baseURL: "https://input.example.invalid/v1", modelName: "input", reasoningEffort: "medium",
};
const prompt: string = "  保留开头空格\n和结尾空格  ";

/**
 * 建立独立的工作区和真实会话日志
 * @param context 测试结束时清理临时目录
 */
async function createWorkspace(context: TestContext): Promise<string> {
	const root: string = await realpath(await mkdtemp(join(tmpdir(), "nca-input-")));
	/** 确认所有会话已关闭后回收临时文件 */
	async function cleanup(): Promise<void> {
		await rm(root, { recursive: true, force: true });
	}

	context.after(cleanup);
	return root;
}

/**
 * 同步接纳发生在网关请求前，接纳后失败不允许同一输入重复调度
 * @param context 拦截模型请求并核实实际请求次数
 */
async function acceptInputOnce(context: TestContext): Promise<void> {
	const root: string = await createWorkspace(context);
	const workspace: ISessionWorkspace = { executionRoot: root };
	const store: SessionStore = new SessionStore(join(root, "state"));
	const journal: ISessionJournal = await store.create(workspace);
	const runtime: SessionRuntime = new SessionRuntime({ config, workspaceRoot: root, journal });
	const events: TRuntimeEvent[] = [];
	const requests: Request[] = [];
	/**
	 * 捕获 SDK 已经发送的请求并返回不可重试的失败
	 * @param input 网关地址或完整请求
	 * @param init 实际请求选项
	 */
	function gateway(input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> {
		requests.push(new Request(input, init));
		return Promise.resolve(new Response("unauthorized", { status: 401 }));
	}

	/**
	 * 记录接纳与完成通知的先后次序
	 * @param event 运行时推送的事件
	 */
	function record(event: TRuntimeEvent): void {
		events.push(event);
	}

	context.mock.method(globalThis, "fetch", gateway);
	/** 视图抛错不能逆转已经完成的输入接纳 */
	function failedView(): never {
		throw new Error("视图异常");
	}

	runtime.subscribe(failedView);
	runtime.subscribe(record);
	const first: TInputDecision = runtime.submitInput("original", prompt);
	try {
		assert.equal(first.status, "started");
		assert.equal(runtime.busy, true);
		assert.partialDeepStrictEqual(journal.events.at(-1)?.data, {
			type: "turn.started", inputId: "original", turnId: first.turnId, prompt,
			model: { modelName: config.modelName, apiType: "chat-completions" },
		});
		assert.ok(!JSON.stringify(journal.events).includes(config.apiKey));
		assert.match(runtime.notice ?? "", /视图更新失败/u);
		assert.equal(events[0]?.type, "turn.started");
		assert.equal(requests.length, 0);
		assert.equal(runtime.submitInput("original", prompt), first);
		const busy: TInputDecision = runtime.submitInput("busy", prompt);
		assert.equal(busy.status, "rejected");
		assert.match(busy.reason, /仍在运行/u);
		await first.completion;
		assert.equal(requests.length, 1);
		assert.ok(requests[0]);
		assert.ok((await requests[0].text()).includes(JSON.stringify(prompt)));
		const finish: TSessionEventData | undefined = journal.events.at(-1)?.data;
		assert.equal(finish?.type, "turn.finished");
		assert.equal(finish.status, "failed");
		assert.equal(events.at(-1)?.type, "turn.finished");
		assert.equal(runtime.submitInput("original", prompt), first);
		assert.equal(runtime.submitInput("busy", prompt), busy);
		assert.equal(requests.length, 1);
	} finally {
		await runtime.close();
	}

	const reopened: ISessionJournal = await store.open(workspace, journal.id);
	const restored: SessionRuntime = new SessionRuntime({ config, workspaceRoot: root, journal: reopened });
	try {
		const previous: TInputDecision = restored.submitInput("original", prompt);
		assert.equal(previous.status, "started");
		assert.equal(previous.turnId, first.turnId);
		await previous.completion;
		assert.equal(requests.length, 1);
		const repeated: TInputDecision = restored.submitInput("new", prompt);
		assert.equal(repeated.status, "started");
		assert.notEqual(repeated.turnId, first.turnId);
		await repeated.completion;
		assert.equal(requests.length, 2);
	} finally {
		await restored.close();
	}
}

/**
 * 交给控制器与终端相同的会话和配置快照
 * @param controller 当前工作区的输入控制器
 * @param inputId 本次按下 Enter 的身份
 */
function capture(controller: TerminalController, inputId: string): IModelInput {
	const state: ITerminalState = controller.snapshot();
	return {
		inputId, prompt, workspaceRoot: state.workspaceRoot, sessionId: state.sessionId,
		modelRevision: state.modelRevision ?? 0, planning: state.planning === true,
	};
}

/**
 * 首次会话写入失败后不记输入历史，只读状态下不能继续发送
 * @param context 注入日志故障并统计网关请求
 */
async function rejectBeforeSending(context: TestContext): Promise<void> {
	const root: string = await createWorkspace(context);
	const store: SessionStore = new SessionStore(join(root, "state"));
	const create: SessionStore["create"] = store.create.bind(store);
	let requests: number = 0;
	/** 最早只在 turn.started 写入时触发故障 */
	function failAppend(): never {
		throw new Error("模拟磁盘无剩余空间");
	}

	/**
	 * 保留真实会话创建过程，只替换后续追加
	 * @param workspace 控制器核对过的实际工作区
	 */
	async function createJournal(workspace: ISessionWorkspace): Promise<ISessionJournal> {
		const journal: ISessionJournal = await create(workspace);
		context.mock.method(journal, "append", failAppend);
		return journal;
	}

	/** 捕获任何未获接纳的模型请求 */
	function unexpectedRequest(): never {
		requests++;
		throw new Error("未接纳的输入不应访问网关");
	}

	context.mock.method(store, "create", createJournal);
	context.mock.method(globalThis, "fetch", unexpectedRequest);
	const controller: TerminalController = new TerminalController(config, root, "workspace", undefined, store);
	try {
		const stale: IModelInput = capture(controller, "stale");
		await controller.submit("/new");
		const expired: TInputDecision = await controller.submitInput(stale);
		assert.equal(expired.status, "rejected");
		assert.equal(controller.snapshot().sessionId, undefined);
		const failed: TInputDecision = await controller.submitInput(capture(controller, "failure"));
		assert.equal(failed.status, "rejected");
		assert.match(failed.reason, /模拟磁盘无剩余空间/u);
		assert.equal(controller.snapshot().sessionReadOnly, true);
		const blocked: TInputDecision = await controller.submitInput(capture(controller, "readonly"));
		assert.equal(blocked.status, "rejected");
		assert.equal(requests, 0);
		assert.deepEqual(controller.snapshot().messages, []);
		assert.deepEqual(controller.inputHistory, []);
		assert.deepEqual(readInputHistory(root), []);
	} finally {
		await controller.close();
	}
}

void test("SessionRuntime 在请求前接纳 inputId，网关失败或重开会话都不重复派发", acceptInputOnce);
void test("TerminalController 拒收过期、turn.started 写失败和只读输入，不访问网关或写历史", rejectBeforeSending);
