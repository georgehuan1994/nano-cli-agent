import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";

import { MockExecutionBackend } from "../eval/multi/backend.js";
import type { IWorkspaceOperation } from "../eval/multi/workspace.js";
import type { IOpenAIConfig } from "../types.js";
import { SessionHistory } from "./context/sessionHistory.js";
import { ExecutionSession } from "./execution/session.js";
import { ModelRequests } from "./modelRequests.js";
import { runAgentOutcome, type TRunOutcome, type TToolEvent } from "./runAgent.js";
import { TurnBudget, TurnBudgetError } from "./turnBudget.js";

const config: IOpenAIConfig = { baseURL: "https://offline.invalid/v1", apiKey: "fixture", modelName: "fixture" };

/** 此处只验收完整消息和结果 */
function ignoreToken(): void {}

/**
 * 生成可跨网络分块的 SSE 负载
 * @param events 按网关发送顺序排列的事件
 */
function stream(...events: object[]): string {
	let body: string = "";
	for (const event of events) {
		body += `data: ${JSON.stringify(event)}\n\n`;
	}

	return `${body}data: [DONE]\n\n`;
}

/**
 * 生成 Chat Completions 增量
 * @param delta 当前文本或函数调用
 * @param reason 可选的协议结束原因
 */
function chat(delta: object, reason?: string): object {
	return { id: "completion", created: 1, model: "fixture", choices: [{ index: 0, delta, finish_reason: reason }] };
}

/**
 * 生成带文本的 Responses 流，包括未完成与断流场景
 * @param reason 正常结束、具体的未完成原因或断流
 */
function responses(reason: string): string {
	const item: object = { id: "msg", type: "message" };
	const events: object[] = [
		{ type: "response.output_item.added", output_index: 0, item },
		{ type: "response.output_text.delta", item_id: "msg", delta: "正文" },
		{ type: "response.output_item.done", output_index: 0, item },
	];
	if (reason !== "disconnect") {
		events.push({
			type: reason === "stop" ? "response.completed" : "response.incomplete",
			response: {
				usage: { input_tokens: 11, output_tokens: 2 },
				...(reason === "stop" ? {} : { incomplete_details: { reason } }),
			},
		});
	}

	return stream(...events);
}

/** 通过真实回环 HTTP 核对四种网关的正文、结束原因与一次性提交 */
async function verifyFinishReasons(): Promise<void> {
	let body: string = "";
	let calls: number = 0;
	/**
	 * 仅向本地 SDK 返回本用例准备的增量
	 * @param request SDK 发出的 HTTP 请求
	 * @param response 当前回环连接
	 */
	function reply(request: IncomingMessage, response: ServerResponse): void {
		request.resume();
		calls++;
		response.writeHead(200, { "content-type": "text/event-stream" });
		response.end(body);
	}

	const server: Server = createServer(reply);
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const baseURL: string = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/v1`;
	const configurations: IOpenAIConfig[] = [
		{ ...config, baseURL }, { ...config, baseURL, provider: "deepseek" },
		{ ...config, baseURL, deepseekChat: true }, { ...config, baseURL, apiType: "responses" },
	];
	try {
		for (const model of configurations) {
			for (const reason of ["stop", "length", "content_filter", "disconnect"]) {
				body = model.apiType === "responses" ? responses(reason === "length" ? "max_output_tokens" : reason)
					: stream(chat({ role: "assistant", content: "正文" }, reason === "disconnect" ? undefined : reason));
				const history: SessionHistory = new SessionHistory();
				const tokens: string[] = [];
				const outcome: TRunOutcome = await runAgentOutcome(model, history, "任务", {
					onToken: tokens.push.bind(tokens),
				});
				assert.equal(tokens.join(""), "正文");
				assert.equal("gatewayFailure" in outcome, reason !== "stop", JSON.stringify({ reason, outcome }));
				assert.equal(history.begin([]).entries.length, reason === "stop" ? 2 : 0);
			}
		}

		assert.equal(calls, 16);
	} finally {
		server.close();
		server.closeAllConnections();
	}
}

/** 在 HTTP 回环统计真实发送次数，响应正文中的私密信息不得进入尝试记录 */
async function verifyRetries(): Promise<void> {
	let status: number = 429;
	let count: number = 0;
	/**
	 * 每组第一次发送返回暂时故障，下一次正常定稿
	 * @param request 当前实际连接
	 * @param response 当前 HTTP 响应
	 */
	function reply(request: IncomingMessage, response: ServerResponse): void {
		request.resume();
		count++;
		if (count === 1) {
			response.writeHead(status).end("sensitive");
		} else {
			response.writeHead(200, { "content-type": "text/event-stream" });
			response.end(stream(chat({ content: "完成" }, "stop")));
		}
	}

	const server: Server = createServer(reply);
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const baseURL: string = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/v1`;
	try {
		for (const limit of [1, 2, 3]) {
			const budget: TurnBudget = new TurnBudget({ maxRequests: limit });
			const requests: ModelRequests = new ModelRequests(budget);
			count = 0;
			status = limit === 3 ? 503 : 429;
			try {
				const result: Promise<TRunOutcome> = runAgentOutcome({ ...config, baseURL }, new SessionHistory(), "检查",
					{ onToken: ignoreToken, budget, requests });
				if (limit === 1) {
					await assert.rejects(result, TurnBudgetError);
					assert.equal(budget.snapshot().reason, "request_limit");
				} else {
					assert.partialDeepStrictEqual(await result, { text: "完成" });
					assert.partialDeepStrictEqual(requests.attempts[1], { stepId: 1, attemptId: 2, finishReason: "stop" });
				}

				assert.equal(count, Math.min(limit, 2));
				assert.equal(budget.snapshot().requests, count);
				assert.equal(requests.attempts.length, count);
				assert.equal(requests.attempts[0]?.httpStatus, status);
				assert.doesNotMatch(JSON.stringify(requests.attempts), /sensitive/u);
			} finally {
				budget.finish();
			}
		}
	} finally {
		server.close();
		server.closeAllConnections();
	}
}

/**
 * 核对模型型请求共用配额，直接 HTTP 单记，退避中取消不产生额外请求
 * @param context 隔离实际发送边界
 */
async function sharedBudget(context: TestContext): Promise<void> {
	const budget: TurnBudget = new TurnBudget({ maxRequests: 3 });
	const requests: ModelRequests = new ModelRequests(budget);
	let count: number = 0;
	/** 记录真实发送，最后一次请求用于验证取消 */
	function send(): Promise<Response> {
		count++;
		return Promise.resolve(new Response("", { status: count > 4 ? 429 : 200 }));
	}

	context.mock.method(globalThis, "fetch", send);
	try {
		for (const kind of ["summary", "model", "search", "search-http"] as const) {
			await requests.sender(kind)(config.baseURL);
			assert.equal(requests.attempts.at(-1)?.kind, kind);
		}

		assert.equal(budget.snapshot().requests, 3);
		await assert.rejects(requests.sender("model")(config.baseURL), TurnBudgetError);
		assert.equal(count, 4);
		assert.equal(requests.attempts.length, 4);
		const stop: AbortController = new AbortController();
		const retry: Promise<Response> = new ModelRequests().sender("summary")(config.baseURL, { signal: stop.signal });
		await new Promise<void>(setImmediate);
		stop.abort();
		await assert.rejects(retry, { name: "AbortError" });
		assert.equal(count, 5);
	} finally {
		budget.finish();
	}
}

/**
 * 注入先声明后完成的调用、重复 ID、截断和不完整参数
 * @param context 捕获第二次采样及工具回交次序
 */
async function verifyBatches(context: TestContext): Promise<void> {
	const name: string = "getCurrentDateTime";
	const first: object = { index: 0, id: "first", type: "function", function: { name, arguments: "{" } };
	const second: object = { index: 1, id: "second", type: "function", function: { name, arguments: "{}" } };
	const start: object = chat({ role: "assistant", tool_calls: [first, second] });
	const close: object = { index: 0, function: { arguments: "}" } };
	const broken: string[] = [
		stream(start, chat({ tool_calls: [close] }, "length")),
		stream(start, chat({}, "tool_calls")),
		stream(chat({ tool_calls: [{ ...second, index: 0 }, second] }, "tool_calls")),
		stream(chat({ tool_calls: [second, second] }, "tool_calls")),
		stream(chat({ tool_calls: [{ ...second, id: "" }] }, "tool_calls")),
		stream(chat({ content: "缺少调用" }, "tool_calls")),
	];
	let next: string = "";
	const received: string[] = [];
	/**
	 * 捕获实际出站请求，第一步后切换到正常定稿
	 * @param input SDK 请求地址
	 * @param init SDK 请求内容
	 */
	async function reply(input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> {
		received.push(await new Request(input, init).text());
		const result: string = next;
		next = stream(chat({ content: "完成" }, "stop"));
		return new Response(result, { headers: { "content-type": "text/event-stream" } });
	}

	context.mock.method(globalThis, "fetch", reply);
	const events: TToolEvent[] = [];
	const options: Parameters<typeof runAgentOutcome>[3] = {
		onToken: ignoreToken, onToolEvent: events.push.bind(events),
	};
	for (const invalid of broken) {
		next = invalid;
		const result: TRunOutcome = await runAgentOutcome(config, new SessionHistory(), "检查", options);
		assert.ok("gatewayFailure" in result, invalid);
		assert.equal(events.length, 0);
	}

	assert.equal(received.length, broken.length);
	next = stream(start, chat({ tool_calls: [close] }, "tool_calls"));
	const result: TRunOutcome = await runAgentOutcome(config, new SessionHistory(), "检查", options);
	assert.partialDeepStrictEqual(result, { text: "完成" });
	assert.equal(events[0]?.toolCallId, "first");
	assert.equal(received.length, broken.length + 2);
	assert.match(received.at(-1) ?? "", /"id":"first".*"id":"second".*"tool_call_id":"first".*"tool_call_id":"second"/u);
}

/**
 * 写调用先声明但最后才解析完整，后置读取必须等待实际写入或拒绝
 * @param context 拦截 SDK 的第二次采样以检查真实工具结果
 */
async function verifyWriteFirst(context: TestContext): Promise<void> {
	const patch: string = "*** Begin Patch\n*** Update File: file.txt\n@@\n-old\n+new\n*** End Patch";
	const write: object = { index: 0, id: "write", type: "function", function: { name: "applyPatch", arguments: "{" } };
	const read: object = { index: 1, id: "read", type: "function",
		function: { name: "readFile", arguments: JSON.stringify({ path: "file.txt" }) } };
	const first: string = stream(
		chat({ content: "先改再读", tool_calls: [write, read] }),
		chat({ tool_calls: [{ index: 0, function: { arguments: JSON.stringify({ patch }).slice(1) } }] }, "tool_calls"),
	);
	const received: string[] = [];
	/**
	 * 仅在生成完整调用批次后返回最终答复
	 * @param input SDK 传入的 URL
	 * @param init SDK 传入的请求体
	 */
	async function gateway(input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> {
		received.push(await new Request(input, init).text());
		return new Response(received.length === 1 ? first : stream(chat({ content: "结束" }, "stop")),
			{ headers: { "content-type": "text/event-stream" } });
	}

	context.mock.method(globalThis, "fetch", gateway);
	for (const mode of ["allowed", "denied", "plan"]) {
		received.length = 0;
		const operations: IWorkspaceOperation[] = [];
		/** 模拟实际派发前失去写入权限 */
		function allowsMutation(): boolean {
			return mode !== "denied";
		}

		const session: ExecutionSession = new ExecutionSession({
			workspaceRoot: process.cwd(), allowsMutation,
			backend: new MockExecutionBackend({ "file.txt": "old\n" }, [], operations),
		});
		try {
			const result: TRunOutcome = await runAgentOutcome(config, new SessionHistory(), "核对文件", {
				onToken: ignoreToken, executionSession: session,
				...(mode === "plan" ? { planRoot: process.cwd() } : {}),
			});
			assert.partialDeepStrictEqual(result, { text: "结束" });
			assert.equal(received.length, 2);
			const body: string = received[1] ?? "";
			assert.match(body, /"tool_call_id":"write".*"tool_call_id":"read"/u);
			assert.match(body.slice(body.indexOf("\"tool_call_id\":\"read\"")), mode === "allowed" ? /new/u : /old/u);
			assert.equal(operations.length, mode === "allowed" ? 2 : 1);
			assert.equal(operations.at(-1)?.kind, "read");
			if (mode === "plan") {
				assert.match(body, /本轮未开放该工具/u);
				assert.doesNotMatch(received[0] ?? "", /applyPatch/u);
			}
		} finally {
			await session.close();
		}
	}
}

void test("applyPatch 后置分片不允许 readFile 抢跑，Plan 与实际撤权均零写入", verifyWriteFirst);
void test("四类 provider 的 HTTP 回环仅在 stop 后提交非空正文", verifyFinishReasons);
void test("summary、主模型和模型搜索共享配额，取消退避与直接 HTTP 分别计数", sharedBudget);
void test("主模型的 HTTP 429 与 503 按实际尝试扣 TurnBudget", verifyRetries);
void test("Chat 分片先声明的调用先回交，重复 ID 或残缺批次零执行", verifyBatches);
