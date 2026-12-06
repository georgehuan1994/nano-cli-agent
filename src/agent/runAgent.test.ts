import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import type { ModelMessage } from "ai";

import type { IOpenAIConfig } from "../types.js";
import { type IRunResult, runAgent, type TToolEvent } from "./runAgent.js";

const config: IOpenAIConfig = {
	baseURL: "https://gateway.example.com/v1",
	apiKey: "test-gateway-key",
	modelName: "test-model",
	reasoningEffort: "medium",
};
const query: string = "示例 CLI 最新版本";
const messages: ModelMessage[] = [{ role: "user", content: query }];
const searchURL: string = "https://api.deepseek.com/v1/tools/search";
const releaseURL: string = "https://example.com/releases/8.7.6";

interface IChatRequest {
	/** 暴露给模型的工具声明 */
	tools?: unknown[];
	/** 本步骤指定的工具选择策略 */
	tool_choice?: string;
	/** 模型收到的对话及工具消息 */
	messages: {
		/** 消息的发送角色 */
		role: string;
		/** 工具结果关联的调用标识 */
		tool_call_id?: string;
		/** 工具消息中序列化的结果或错误 */
		content: unknown;
	}[];
}

/**
 * 构造包含一个增量的 Chat Completions SSE 响应
 * @param delta 工具调用或最终回答的增量
 * @param finishReason 模型结束生成的原因
 */
function streamCompletion(delta: object, finishReason: string): Response {
	const chunk: object = {
		id: "test-completion",
		model: config.modelName,
		created: 1,
		choices: [{ index: 0, delta, finish_reason: finishReason }],
	};
	return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
		headers: { "Content-Type": "text/event-stream" },
	});
}

/**
 * 依次模拟模型请求搜索、工具执行和模型答复，并保留实际发出的请求
 * @param context 为当前用例恢复 fetch 的测试上下文
 * @param searchReply 搜索服务返回的响应或请求处理函数
 * @param finalText 模型第二次生成的文本
 */
function mockTurn(
	context: TestContext,
	searchReply: Response | ((request: Request) => Response),
	finalText: string,
): Request[] {
	const requests: Request[] = [];
	const call: object = {
		index: 0,
		id: "search-1",
		type: "function",
		function: { name: "webSearch", arguments: JSON.stringify({ query }) },
	};
	const replies: (Response | ((request: Request) => Response))[] = [
		streamCompletion({ role: "assistant", tool_calls: [call] }, "tool_calls"),
		searchReply,
		streamCompletion({ role: "assistant", content: finalText }, "stop"),
	];

	/**
	 * 将每一次请求交给对应的模拟响应
	 * @param input 请求目标
	 * @param init 请求选项
	 */
	function mockFetch(input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> {
		const request: Request = new Request(input, init);
		requests.push(request);
		const reply: (typeof replies)[number] | undefined = replies.shift();
		assert.ok(reply, "出现额外的 fetch 请求");
		return Promise.resolve(typeof reply === "function" ? reply(request) : reply);
	}

	context.mock.method(globalThis, "fetch", mockFetch);
	return requests;
}

/**
 * 检查两步 Chat Completions 之间的搜索请求并读取返还模型的工具消息
 * @param requests 工具轮中按调用顺序记录的 HTTP 请求
 */
async function readToolMessage(requests: Request[]): Promise<string> {
	assert.equal(requests.length, 3);
	const [first, search, second]: Request[] = requests;
	assert.ok(first && search && second);
	assert.equal(first.url, `${config.baseURL}/chat/completions`);
	const firstBody: IChatRequest = await first.json() as IChatRequest;
	assert.partialDeepStrictEqual(firstBody.tools, [{
		type: "function",
		function: {
			name: "webSearch",
			parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
		},
	}]);
	assert.equal(search.url, searchURL);
	assert.equal(search.headers.get("Authorization"), `Bearer ${config.apiKey}`);
	assert.equal(second.url, first.url);
	const body: IChatRequest = await second.json() as IChatRequest;
	assert.equal(body.tool_choice, "none");
	const message: IChatRequest["messages"][number] | undefined = body.messages.at(-1);
	assert.equal(message?.role, "tool");
	assert.equal(message.tool_call_id, "search-1");
	assert.ok(typeof message.content === "string");
	return message.content;
}

/**
 * 验证 webSearch 的结果和引用经过第二步模型请求
 * @param context 当前用例的 mock 上下文
 */
async function searchAndAnswer(context: TestContext): Promise<void> {
	const answer: string = `示例 CLI 的版本为 8.7.6，详见 ${releaseURL}`;
	const result: object = { title: "示例 CLI 发版记录", url: releaseURL, snippet: "已发布 8.7.6 版本" };
	const requests: Request[] = mockTurn(context, Response.json({ results: [result] }), answer);
	const events: TToolEvent[] = [];
	const tokens: string[] = [];
	const response: IRunResult = await runAgent(config, messages, {
		onToolEvent: events.push.bind(events),
		onToken: tokens.push.bind(tokens),
	});

	const content: string = await readToolMessage(requests);
	assert.ok(content.includes("已发布 8.7.6 版本"));
	assert.ok(content.includes(releaseURL));
	assert.equal(events.length, 2);
	assert.equal(events[0]?.type, "tool-call");
	assert.equal(events[0].toolName, "webSearch");
	assert.deepEqual(events[0].input, { query });
	assert.equal(events[1]?.type, "tool-result");
	assert.equal(events[1].toolCallId, events[0].toolCallId);
	assert.equal(tokens.join(""), answer);
	assert.equal(response.text, answer);
}

/**
 * 验证搜索鉴权失败进入模型的第二步并保留错误事件
 * @param context 当前用例的 mock 上下文
 */
async function explainUnauthorizedSearch(context: TestContext): Promise<void> {
	const answer: string = "搜索服务未通过鉴权，暂时无法核实版本";
	const requests: Request[] = mockTurn(context, new Response("unauthorized", { status: 401 }), answer);
	const events: TToolEvent[] = [];
	const tokens: string[] = [];
	const response: IRunResult = await runAgent(config, messages, {
		onToolEvent: events.push.bind(events),
		onToken: tokens.push.bind(tokens),
	});

	const content: string = await readToolMessage(requests);
	assert.match(content, /401/);
	assert.match(content, /DeepSeek/i);
	assert.match(content, /OPENAI_API_KEY/);
	assert.ok(!content.includes(config.apiKey));
	assert.equal(events[0]?.type, "tool-call");
	assert.equal(events[1]?.type, "tool-error");
	assert.equal(events[1].toolCallId, events[0].toolCallId);
	assert.equal(response.text, answer);
}

/**
 * 验证调用方在搜索期间取消会中止搜索和本轮模型生成
 * @param context 当前用例的 mock 上下文
 */
async function cancelDuringSearch(context: TestContext): Promise<void> {
	const controller: AbortController = new AbortController();

	/**
	 * 在搜索请求发出后模拟用户取消
	 * @param request 用于观察取消信号的搜索请求
	 */
	function abortSearch(request: Request): Response {
		controller.abort();
		request.signal.throwIfAborted();
		return Response.json({ results: [] });
	}

	const requests: Request[] = mockTurn(context, abortSearch, "取消后不应生成答复");
	const tokens: string[] = [];
	await assert.rejects(runAgent(config, messages, {
		abortSignal: controller.signal,
		onToken: tokens.push.bind(tokens),
	}), /取消/);
	assert.equal(requests.length, 2);
	assert.equal(requests[1]?.url, searchURL);
	assert.equal(requests[1].signal.aborted, true);
	assert.deepEqual(tokens, []);
}

void test("runAgent 将 webSearch 的版本和 URL 交回模型生成流式答复", searchAndAnswer);
void test("runAgent 在 webSearch 返回 HTTP 401 后转发鉴权错误并继续答复", explainUnauthorizedSearch);
void test("runAgent 在 webSearch 期间取消时中止本轮请求", cancelDuringSearch);
