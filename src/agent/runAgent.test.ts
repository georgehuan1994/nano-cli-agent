import assert from "node:assert/strict";
import { type Mock, test, type TestContext } from "node:test";

import { Laminar, LaminarAttributes } from "@lmnr-ai/lmnr";

import { traceTurn } from "../laminar.js";
import type { IOpenAIConfig } from "../types.js";
import { type HistoryTurn, SessionHistory } from "./context/sessionHistory.js";
import { type IRunResult, runAgent, runAgentOutcome, type TRunOutcome, type TToolEvent } from "./runAgent.js";
import type { IProjectInstructions } from "./system/projectInstructions.js";
import { TurnBudget, TurnBudgetError } from "./turnBudget.js";

const config: IOpenAIConfig = {
	baseURL: "https://gateway.example.com/v1",
	apiKey: "test-gateway-key",
	modelName: "test-model",
	reasoningEffort: "medium",
};
const searchConfig: IOpenAIConfig = {
	...config, baseURL: "https://api.deepseek.com", modelName: "deepseek-flash", provider: "deepseek", webSearch: true,
};
const searchReasoning: string = "先核对版本来源";
const query: string = "示例 CLI 最新版本";
const searchURL: string = "https://api.deepseek.com/v1/tools/search";
const releaseURL: string = "https://example.com/releases/8.7.6";

interface IChatRequest {
	/** 请求使用的网关模型 ID */
	model: string;
	/** 原样发送给 Chat Completions 网关的推理档位 */
	reasoning_effort?: string;
	/** 暴露给模型的工具声明 */
	tools?: unknown[];
	/** 本步骤指定的工具选择策略 */
	tool_choice?: string;
	/** 模型请求是否使用流式响应 */
	stream?: boolean;
	/** 模型收到的对话及工具消息 */
	messages: {
		/** 消息的发送角色 */
		role: string;
		/** 工具结果关联的调用标识 */
		tool_call_id?: string;
		/** 助手请求执行的函数和参数 */
		tool_calls?: {
			/** 关联工具返回的标识 */
			id: string;
			/** 模型请求调用的函数 */
			function: {
				/** 注册的工具名 */
				name: string;
				/** 序列化的调用参数 */
				arguments: string;
			};
		}[];
		/** DeepSeek 思考模式要求回传的同模型推理片段 */
		reasoning_content?: string;
		/** 工具消息中序列化的结果或错误 */
		content: unknown;
	}[];
}

/**
 * 构造单个 Chat Completions SSE 分片
 * @param delta 工具调用或最终回答的增量
 * @param finishReason 模型结束生成的原因
 */
function chatChunk(delta: object, finishReason?: string): string {
	const chunk: object = {
		id: "test-completion",
		model: config.modelName,
		created: 1,
		choices: [{ index: 0, delta, finish_reason: finishReason }],
	};
	return `data: ${JSON.stringify(chunk)}\n\n`;
}

/**
 * 构造包含多个增量及结束标记的 SSE 响应
 * @param chunks 已编码的 Chat Completions 分片
 */
function chatStream(...chunks: readonly string[]): Response {
	return new Response(`${chunks.join("")}data: [DONE]\n\n`, {
		headers: { "Content-Type": "text/event-stream" },
	});
}

/**
 * 构造包含一个增量的 Chat Completions SSE 响应
 * @param delta 工具调用或最终回答的增量
 * @param finishReason 模型结束生成的原因
 */
function streamCompletion(delta: object, finishReason: string): Response {
	return chatStream(chatChunk(delta, finishReason));
}

/**
 * 验证正常正文之后的网关协议错误会返回脱敏结果而不提交历史
 * @param context 拦截网关与提交历史的测试上下文
 */
async function unexpectedStreamShape(context: TestContext): Promise<void> {
	/** 返回包含正常正文和一个无效增量的 SSE */
	function mockFetch(): Promise<Response> {
		return Promise.resolve(chatStream(chatChunk({ content: "先检查一下" }),
			chatChunk({ content: { discarded: config.apiKey } }, "stop")));
	}

	const tokens: string[] = [];
	/** 失败时绝不能调用提交回调 */
	function unexpectedCommit(): never {
		return assert.fail("失败的轮次不能提交历史");
	}

	context.mock.method(globalThis, "fetch", mockFetch);
	const outcome: TRunOutcome = await runAgentOutcome(config, new SessionHistory(), query,
		{ onToken: tokens.push.bind(tokens), beforeCommit: unexpectedCommit });
	assert.deepEqual(outcome, { gatewayFailure: "网关响应格式无效。" });
	assert.deepEqual(tokens, ["先检查一下"]);
}

/**
 * 验证未配置搜索时模型仍可回答，请求中也没有搜索声明
 * @param context 拦截所有网络请求的测试上下文
 */
async function runWithoutSearchCapability(context: TestContext): Promise<void> {
	/**
	 * 检查网关请求，并返回无需网络搜索的答复
	 * @param input 请求目标
	 * @param init 请求选项
	 */
	async function mockFetch(input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> {
		const request: Request = new Request(input, init);
		assert.equal(request.url, `${config.baseURL}/chat/completions`);
		const body: IChatRequest = await request.json() as IChatRequest;
		assert.doesNotMatch(JSON.stringify(body.tools), /webSearch/);
		assert.match(String(body.messages[0]?.content), /Web search is unavailable/);
		return streamCompletion({ role: "assistant", content: "可以回答本地问题" }, "stop");
	}

	/** 丢弃测试的流式输出 */
	function onToken(): void {}

	const mocked: Mock<typeof fetch> = context.mock.method(globalThis, "fetch", mockFetch);
	const response: IRunResult = await runAgent({ ...config, webSearch: true }, new SessionHistory(), query, { onToken });
	assert.equal(response.text, "可以回答本地问题");
	assert.equal(mocked.mock.callCount(), 1);
}

/**
 * 验证活动时间到期会中止正在等待的网关请求并保留预算原因
 * @param context 拦截网关请求的测试上下文
 */
async function cancelAtActivityLimit(context: TestContext): Promise<void> {
	let now: number = 0;
	let expire: (() => void) | undefined;
	let gatewayStarted: ((signal: AbortSignal) => void) | undefined;
	/**
	 * 保存用于通知测试网关请求已经开始的回调
	 * @param resolve 网关请求开始时交付取消信号
	 */
	function captureGateway(resolve: (signal: AbortSignal) => void): void {
		gatewayStarted = resolve;
	}

	const gateway: Promise<AbortSignal> = new Promise(captureGateway);
	/** 返回假时钟的当前毫秒数 */
	function readTime(): number {
		return now;
	}

	/**
	 * 记录到期回调，网关开始请求后由测试触发
	 * @param deadline 预算到期的回调
	 */
	function schedule(deadline: () => void): () => void {
		expire = deadline;
		/** 清除当前已登记的回调 */
		function clearDeadline(): void {
			expire = undefined;
		}

		return clearDeadline;
	}

	/**
	 * 模拟请求在预算信号被取消前一直处于等待状态
	 * @param input 请求目标
	 * @param init 请求选项
	 */
	function mockFetch(input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> {
		const request: Request = new Request(input, init);
		/**
		 * 将模拟响应挂起到网关收到取消信号
		 * @param resolve 模拟请求不主动返回结果
		 * @param reject 信号中止时结束响应
		 */
		function waitForAbort(resolve: (response: Response) => void, reject: (error: unknown) => void): void {
			/** 用真实请求收到的信号结束模拟响应 */
			function abortResponse(): void {
				reject(request.signal.reason);
			}

			request.signal.addEventListener("abort", abortResponse, { once: true });
		}

		const response: Promise<Response> = new Promise(waitForAbort);
		assert.ok(gatewayStarted);
		gatewayStarted(request.signal);
		return response;
	}

	/** 收到取消前没有可显示内容 */
	function onToken(): void {}

	context.mock.method(globalThis, "fetch", mockFetch);
	const budget: TurnBudget = new TurnBudget({ now: readTime, schedule, maxActiveMs: 100 });
	const pending: Promise<IRunResult> = runAgent(config, new SessionHistory(), query, { onToken, budget });
	const signal: AbortSignal = await gateway;
	const rejected: Promise<void> = assert.rejects(pending, { reason: "activity_limit" });
	assert.ok(expire);
	now = 100;
	expire();
	await rejected;
	assert.equal(signal.aborted, true);
	assert.deepEqual(budget.finish(), { requests: 1, activeMs: 100, approvalWaitMs: 0, reason: "activity_limit" });
}

/**
 * 依次模拟模型请求搜索、工具执行和模型答复，并保留实际发出的请求
 * @param context 为当前用例恢复 fetch 的测试上下文
 * @param searchReply 搜索服务返回的响应或请求处理函数
 * @param finalText 模型第二次生成的文本
 * @param followUpReply 后续一轮使用的模型响应
 */
function mockTurn(
	context: TestContext,
	searchReply: Response | ((request: Request) => Response),
	finalText: string,
	followUpReply?: Response,
): Request[] {
	const requests: Request[] = [];
	const call: object = {
		index: 0,
		id: "search-1",
		type: "function",
		function: { name: "webSearch", arguments: JSON.stringify({ query }) },
	};
	const replies: (Response | ((request: Request) => Response))[] = [
		streamCompletion({ role: "assistant", reasoning_content: searchReasoning, tool_calls: [call] }, "tool_calls"),
		searchReply,
		streamCompletion({ role: "assistant", content: finalText }, "stop"),
	];
	if (followUpReply !== undefined) {
		replies.push(followUpReply);
	}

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
	assert.equal(first.url, `${searchConfig.baseURL}/chat/completions`);
	assert.equal(first.headers.get("Authorization"), `Bearer ${searchConfig.apiKey}`);
	const firstBody: IChatRequest = await first.json() as IChatRequest;
	assert.partialDeepStrictEqual(firstBody.tools, [{
		type: "function",
		function: {
			name: "webSearch",
			parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
		},
	}]);
	assert.equal(search.url, searchURL);
	assert.equal(search.headers.get("Authorization"), `Bearer ${searchConfig.apiKey}`);
	assert.equal(second.url, first.url);
	const body: IChatRequest = await second.json() as IChatRequest;
	assert.notEqual(body.tool_choice, "none");
	assert.equal(body.messages.at(-2)?.reasoning_content, searchReasoning);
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
	const response: IRunResult = await runAgent(searchConfig, new SessionHistory(), query, {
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
 * 验证用户追问时模型能看到先前答复未引用的搜索结果
 * @param context 当前用例的 mock 上下文
 */
async function followUpOnSearch(context: TestContext): Promise<void> {
	const session: SessionHistory = new SessionHistory();
	const secondURL: string = "https://example.com/compatibility";
	const firstAnswer: string = "已发布版本 8.7.6";
	const followUp: string = "上次搜索第二条的 URL 是什么？";
	const searchReply: Response = Response.json({ results: [
		{ title: "发行说明", url: releaseURL, snippet: firstAnswer },
		{ title: "兼容性说明", url: secondURL, snippet: "旧版本兼容" },
	] });
	const requests: Request[] = mockTurn(context, searchReply, firstAnswer, streamCompletion({
		role: "assistant", content: secondURL,
	}, "stop"));
	const tokens: string[] = [];
	const first: IRunResult = await runAgent(searchConfig, session, query, { onToken: tokens.push.bind(tokens) });
	assert.equal(first.text, firstAnswer);
	const second: IRunResult = await runAgent(searchConfig, session, followUp, { onToken: tokens.push.bind(tokens) });
	assert.equal(second.text, secondURL);
	assert.equal(requests.length, 4);
	const request: Request | undefined = requests.at(-1);
	assert.equal(request?.url, `${searchConfig.baseURL}/chat/completions`);
	const body: IChatRequest = await request.json() as IChatRequest;
	const [user, call, result, answer, question]: IChatRequest["messages"] = body.messages.slice(-5);
	assert.deepEqual(user, { role: "user", content: query });
	assert.equal(call?.role, "assistant");
	assert.equal(call.reasoning_content, searchReasoning);
	assert.deepEqual(call.tool_calls, [{
		id: "search-1", type: "function", function: { name: "webSearch", arguments: JSON.stringify({ query }) },
	}]);
	assert.equal(result?.role, "tool");
	assert.equal(result.tool_call_id, "search-1");
	assert.ok(typeof result.content === "string" && result.content.includes(secondURL));
	assert.partialDeepStrictEqual(answer, { role: "assistant", content: firstAnswer });
	assert.deepEqual(question, { role: "user", content: followUp });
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
	const response: IRunResult = await runAgent(searchConfig, new SessionHistory(), query, {
		onToolEvent: events.push.bind(events),
		onToken: tokens.push.bind(tokens),
	});

	const content: string = await readToolMessage(requests);
	assert.match(content, /401/);
	assert.match(content, /DeepSeek/i);
	assert.match(content, /API Key/);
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
	const session: SessionHistory = new SessionHistory();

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
	await assert.rejects(runAgent(searchConfig, session, query, {
		abortSignal: controller.signal,
		onToken: tokens.push.bind(tokens),
	}), /取消/);
	assert.equal(requests.length, 2);
	assert.equal(requests[1]?.url, searchURL);
	assert.equal(requests[1].signal.aborted, true);
	assert.equal(tokens.length, 0);

	// 下一次提交复用同一会话，已取消的搜索和用户输入均不应出现在模型消息里
	await runAgent(config, session, "重新开始", { onToken: tokens.push.bind(tokens) });
	const next: Request | undefined = requests.at(-1);
	assert.ok(next);
	const body: IChatRequest = await next.json() as IChatRequest;
	assert.ok(!JSON.stringify(body.messages).includes(query));
	assert.ok(!JSON.stringify(body.messages).includes("search-1"));
}

interface IHistoryMatch {
	/** 命中条目的稳定标识 */
	id: string;
	/** 匹配文本开头的码点位置 */
	offset: number;
}

interface IHistoryToolResult {
	/** 搜索工具按匹配顺序返回的条目 */
	items?: IHistoryMatch[];
	/** 本页内容 */
	text?: string;
	/** 有下一页时的码点位置 */
	nextOffset?: number;
}

/**
 * 生成模拟模型对本地历史工具的调用
 * @param index 同一步并行调用的顺序
 * @param id 关联工具结果的调用标识
 * @param name 模型选择的工具名
 * @param args 传给工具的参数
 */
function toolCall(index: number, id: string, name: string, args: object): object {
	return { index, id, type: "function", function: { name, arguments: JSON.stringify(args) } };
}

/**
 * 通过出站请求核对剩余预算、无进展提醒与晚到作业只对下一步生效
 * @param context 拦截模拟模型的 HTTP 请求
 */
async function closingAndJobHints(context: TestContext): Promise<void> {
	const budget: TurnBudget = new TurnBudget({ maxRequests: 3 });
	const prompts: string[] = [];
	/** 返回第二步准备之前确认的历史作业 */
	function lateJobContext(): string | undefined {
		return prompts.length === 0 ? undefined : "J7 exited 5";
	}

	/** 只校验最终反馈，忽略流式增量 */
	function onToken(): void {}

	/**
	 * 先重复同一个失败的历史查询，最后请求给出阻塞说明
	 * @param input 传输目标地址
	 * @param init 请求序列化后的消息体
	 */
	async function fetchModel(input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> {
		const request: IChatRequest = await new Request(input, init).json() as IChatRequest;
		prompts.push(String(request.messages[0]?.content));
		if (prompts.length < 3) {
			return streamCompletion({ role: "assistant", tool_calls: [
				toolCall(0, "lookup-" + String(prompts.length), "readHistoryItem", { id: "absent" }),
			] }, "tool_calls");
		}

		return streamCompletion({ role: "assistant", content: "无法回查" }, "stop");
	}

	context.mock.method(globalThis, "fetch", fetchModel);
	try {
		const result: IRunResult = await runAgent(config, new SessionHistory(), query, {
			onToken, budget, lateJobContext,
		});
		assert.equal(result.text, "无法回查");
		assert.equal(prompts.length, 3);
		assert.doesNotMatch(prompts[0] ?? "", /waitForExit|reuse existing code|J7|Change strategy/u);
		assert.match(prompts[1] ?? "", /remaining including this one: 2.*J7 exited 5/su);
		assert.doesNotMatch(prompts[1] ?? "", /Change strategy/u);
		assert.match(prompts[2] ?? "", /remaining including this one: 1.*Change strategy/su);
		assert.equal(budget.snapshot().requests, 3);
	} finally {
		budget.finish();
	}
}

void test("runAgent 向 Chat Completions 反馈晚到作业、相同错误与剩余请求数", closingAndJobHints);

/**
 * 验证兼容 DeepSeek 模型回传推理并在切到另一模型时只保留可移植历史
 * @param context 用于拦截兼容网关请求
 */
async function runCompatibleDeepSeekTurns(context: TestContext): Promise<void> {
	const compatibleDeepSeek: IOpenAIConfig = {
		...config, provider: "openai-compatible", apiType: "chat-completions", deepseekChat: true, webSearch: true,
		baseURL: "https://custom-provider.example.invalid/gateway/v1",
		modelName: "deepseek-v4.1-flash", reasoningEffort: "xhigh",
	};
	const switched: IOpenAIConfig = { ...compatibleDeepSeek, modelName: "gpt-6.2-sol", deepseekChat: false };
	const reasoning: string = "同一模型专用推理";
	const requests: IChatRequest[] = [];
	/**
	 * 让首步调用本地时间工具，并记录供后续步骤验证的请求体
	 * @param input SDK 请求的网关地址
	 * @param init SDK 使用的请求选项
	 */
	async function respond(input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> {
		const request: Request = new Request(input, init);
		assert.equal(request.url, `${compatibleDeepSeek.baseURL}/chat/completions`);
		requests.push(await request.json() as IChatRequest);
		if (requests.length === 1) {
			return chatStream(
				chatChunk({ role: "assistant", reasoning_content: reasoning, content: "我会查询当前时间" }),
				chatChunk({ tool_calls: [{ index: 0, id: "call-time", type: "function",
					function: { name: "getCurrentDateTime", arguments: "{" } }] }),
				chatChunk({ tool_calls: [{ index: 0, id: "call-time", type: "", function: { arguments: "}" } }] },
					"tool_calls"),
			);
		}

		return streamCompletion({ role: "assistant", content: "已完成" }, "stop");
	}

	/** 丢弃本测试中的流式正文 */
	function ignoreText(): void {}

	context.mock.method(globalThis, "fetch", respond);
	const session: SessionHistory = new SessionHistory();
	await runAgent(compatibleDeepSeek, session, "查询当前时间", { onToken: ignoreText });
	await runAgent(compatibleDeepSeek, session, "在同一模型继续", { onToken: ignoreText });
	await runAgent(switched, session, "切换到 GPT 继续", { onToken: ignoreText });
	assert.equal(requests.length, 4);
	const [initial, afterTool, sameModel, otherModel]: IChatRequest[] = requests;
	assert.ok(initial && afterTool && sameModel && otherModel);
	assert.equal(initial.model, compatibleDeepSeek.modelName);
	assert.equal(initial.reasoning_effort, "xhigh");
	assert.doesNotMatch(JSON.stringify(initial.tools), /webSearch/);
	assert.match(String(initial.messages[0]?.content), /Web search is unavailable/);
	assert.equal(afterTool.messages.at(-2)?.reasoning_content, reasoning);
	assert.equal(afterTool.messages.at(-2)?.tool_calls?.[0]?.function.arguments, "{}");
	assert.equal(afterTool.messages.at(-1)?.tool_call_id, "call-time");
	assert.equal(sameModel.messages[2]?.reasoning_content, reasoning);
	assert.equal(otherModel.model, switched.modelName);
	assert.doesNotMatch(JSON.stringify(otherModel.messages), /同一模型专用推理|deepSeekReasoningOrigin/);
	assert.match(JSON.stringify(otherModel.messages), /call-time/);
}

void test("兼容网关的 DeepSeek 拼接空 type 的工具参数增量并按模型回传推理和结果", runCompatibleDeepSeekTurns);

/**
 * 从实际发给网关的消息中获取指定工具结果
 * @param body 当前请求的 Chat Completions 消息
 * @param id 工具调用标识
 */
function toolResult(body: IChatRequest, id: string): IHistoryToolResult {
	for (const message of body.messages) {
		if (message.role === "tool" && message.tool_call_id === id) {
			assert.ok(typeof message.content === "string");
			return JSON.parse(message.content) as IHistoryToolResult;
		}
	}

	return assert.fail(`未找到工具结果 ${id}`);
}

/**
 * 模拟已归档的命令及其包含 Unicode 字符的长日志
 * @param session 后续交互会复用的会话
 * @param quote 用户最初给出的原话
 * @param expected 供历史工具精确定位的断言
 */
function recordCommand(session: SessionHistory, quote: string, expected: string): void {
	const turn: HistoryTurn = session.begin(quote);
	const toolCallId: string = "command-1";
	const toolName: string = "execCommand";
	const text: string = "通过 ✅\n".repeat(1_200) + expected;
	const endCursor: number = Buffer.byteLength(text);
	turn.stage([
		{ role: "assistant", content: [{
			type: "tool-call", toolCallId, toolName, input: { command: "pnpm test", description: "运行测试" },
		}] },
		{ role: "tool", content: [{
			type: "tool-result", toolCallId, toolName,
			output: { type: "json", value: {
				sessionId: "job-1", status: "exited", exitCode: 1, scope: "workspace", cwd: ".", description: "运行测试",
				inputMode: "none", durationMs: 100, startedAt: 1, startCursor: 0, endCursor,
				output: { startCursor: 0, nextCursor: endCursor, endCursor, chunks: [{ channel: "stdout", text }],
					truncated: false, expired: false },
			} },
		}] },
		{ role: "assistant", content: "有一条断言失败" },
	]);
	turn.commit({ summary: "", through: 0 });
}

/**
 * 连续压缩后模拟模型检索原始用户消息并分两页找回命令输出
 * @param context 当前用例的 mock 上下文
 */
async function recoverAfterCompaction(context: TestContext): Promise<void> {
	const session: SessionHistory = new SessionHistory();
	const limited: IOpenAIConfig = { ...config, contextWindow: 8_000 };
	const projectInstructions: IProjectInstructions = {
		path: "AGENTS.md", text: "测试名称采用中文并保留 API 名称\n",
	};
	const quote: string = "校验规约：输出时保留原始徽标 🧪";
	const prefix: string = "Expected:🔬";
	const expected: string = `${prefix} actual:🧬`;
	recordCommand(session, quote, expected);

	const tokens: string[] = [];
	const onToken: (value: string) => number = tokens.push.bind(tokens);
	const filler: string = " mango".repeat(5_700);
	const summary: string = "已完成先前的验证，具体日志和要求保存在会话档案";
	const summaryTurns: Set<string> = new Set();
	let currentInput: string = "";
	let rejectSummary: boolean = false;
	let recalling: boolean = false;
	let recallSteps: number = 0;
	let logID: string = "";

	/**
	 * 依次模拟定位记录、读取两条记录、续读长日志和给出最终答复
	 * @param body 提交给模型的实际消息
	 */
	function recallResponse(body: IChatRequest): Response {
		recallSteps++;
		if (recallSteps === 1) {
			const visible: string = JSON.stringify(body.messages);
			assert.ok(visible.includes(summary));
			assert.ok(!visible.includes(quote));
			assert.ok(!visible.includes(expected));
			assert.ok(!visible.includes("这轮摘要应失败"));
			return streamCompletion({ role: "assistant", tool_calls: [
				toolCall(0, "find-user", "searchHistory", { role: "user", query: "校验规约" }),
				toolCall(1, "find-log", "searchHistory", { role: "tool", toolName: "execCommand", query: prefix }),
			] }, "tool_calls");
		}

		if (recallSteps === 2) {
			const user: IHistoryMatch | undefined = toolResult(body, "find-user").items?.[0];
			const log: IHistoryMatch | undefined = toolResult(body, "find-log").items?.[0];
			assert.ok(user && log && log.offset > 1_000);
			logID = log.id;
			return streamCompletion({ role: "assistant", tool_calls: [
				toolCall(0, "read-user", "readHistoryItem", { id: user.id }),
				toolCall(1, "read-log", "readHistoryItem", {
					id: log.id, offset: log.offset, limit: Array.from(prefix).length,
				}),
			] }, "tool_calls");
		}

		if (recallSteps === 3) {
			const user: IHistoryToolResult = toolResult(body, "read-user");
			const log: IHistoryToolResult = toolResult(body, "read-log");
			assert.ok(user.text?.includes(quote) === true);
			assert.equal(log.text, prefix);
			assert.ok(typeof log.nextOffset === "number");
			return streamCompletion({ role: "assistant", tool_calls: [
				toolCall(0, "read-more", "readHistoryItem", { id: logID, offset: log.nextOffset }),
			] }, "tool_calls");
		}

		assert.equal(recallSteps, 4);
		const page: IHistoryToolResult = toolResult(body, "read-more");
		assert.ok(typeof page.text === "string");
		assert.ok((prefix + page.text).includes(expected));
		return streamCompletion({ role: "assistant", content: expected }, "stop");
	}

	/**
	 * 分别模拟流式主模型与非流式摘要请求，并拦截意外的外部网络调用
	 * @param input HTTP 请求目标
	 * @param init HTTP 请求选项
	 */
	async function mockFetch(input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> {
		const request: Request = new Request(input, init);
		assert.equal(request.url, `${config.baseURL}/chat/completions`);
		const body: IChatRequest = await request.json() as IChatRequest;
		if (body.stream === true) {
			assert.equal(rejectSummary, false);
			assert.equal(body.messages[0]?.role, "system");
			assert.ok(String(body.messages[0].content).endsWith(projectInstructions.text));
			return recalling ? recallResponse(body) : streamCompletion({ role: "assistant", content: filler }, "stop");
		}

		assert.equal(body.tools?.length ?? 0, 0);
		if (rejectSummary) {
			return Response.json({ error: { message: "模拟摘要失败" } }, { status: 400 });
		}

		summaryTurns.add(currentInput);
		return Response.json({
			id: "summary", created: 1, model: config.modelName,
			choices: [{ index: 0, message: { role: "assistant", content: summary }, finish_reason: "stop" }],
			usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
		});
	}

	context.mock.method(globalThis, "fetch", mockFetch);
	// 先用宽松预算写入完整历史，再让小窗口通过同一个网关生成摘要
	await runAgent(config, session, "继续分析", { onToken, projectInstructions });
	const beforeFailure: typeof session.committed = session.committed;
	const summaryOnly: TurnBudget = new TurnBudget({ maxRequests: 1 });
	currentInput = "这轮摘要占用唯一请求";
	try {
		await assert.rejects(runAgent(limited, session, currentInput, {
			onToken, projectInstructions, budget: summaryOnly,
		}), TurnBudgetError);
		assert.equal(summaryOnly.snapshot().requests, 1);
		assert.equal(summaryOnly.snapshot().reason, "request_limit");
		assert.equal(summaryTurns.delete(currentInput), true);
	} finally {
		summaryOnly.finish();
	}

	rejectSummary = true;
	await assert.rejects(runAgent(limited, session, "这轮摘要应失败", { onToken, projectInstructions }), /摘要/);
	assert.equal(session.committed, beforeFailure);
	rejectSummary = false;
	for (let iteration: number = 0; iteration < 4; iteration++) {
		currentInput = `记录第 ${String(iteration)} 轮分析`;
		await runAgent(limited, session, currentInput, { onToken, projectInstructions });
	}

	recalling = true;
	currentInput = "最早的约束原话和当时断言的期望值、实际值分别是什么？";
	const answer: IRunResult = await runAgent(limited, session, currentInput, { onToken, projectInstructions });
	assert.ok(summaryTurns.size >= 2);
	assert.equal(answer.text, expected);
	assert.equal(recallSteps, 4);
}

/**
 * 验证 AGENTS.md 本身超出预算时，主模型和摘要均不发请求
 * @param context 拦截网关调用的测试上下文
 */
async function rejectOversizedInstructions(context: TestContext): Promise<void> {
	/** 记录意外发出的网关请求 */
	function unexpectedRequest(): Response {
		return new Response("意外的请求", { status: 400 });
	}

	const mock: ReturnType<typeof context.mock.method> = context.mock.method(globalThis, "fetch", unexpectedRequest);
	const configWithWindow: IOpenAIConfig = { ...config, contextWindow: 8_000 };
	const projectInstructions: IProjectInstructions = { path: "AGENTS.md", text: " project".repeat(8_000) };
	const tokens: string[] = [];
	await assert.rejects(runAgent(configWithWindow, new SessionHistory(), query, {
		onToken: tokens.push.bind(tokens), projectInstructions,
	}), /系统提示.*超过输入预算/u);
	assert.equal(mock.mock.callCount(), 0);
}

interface IObservedSpan {
	/** 实际写入的 span 名称 */
	name: string;
	/** 交给追踪处理器的属性 */
	attributes: Record<string, unknown>;
	/** 追踪 SDK 附带的事件和异常 */
	events: unknown[];
}

/**
 * 找到只记录统计的模型步骤
 * @param span 已结束的追踪片段
 */
function isModelSpan(span: IObservedSpan): boolean {
	return span.name === "nano-cli-agent.model";
}

/**
 * 确认失败的轮次用固定状态记录
 * @param span 已结束的追踪片段
 */
function isFailedTurn(span: IObservedSpan): boolean {
	return span.name === "nano-cli-agent.turn" && span.attributes["nano.turn.outcome"] === "failed";
}

/**
 * 检查启用追踪时网关仍收到工具结果，而内存处理器只收到元数据
 * @param context 为本用例恢复模拟网关的上下文
 */
async function traceWithoutPayloads(context: TestContext): Promise<void> {
	const payload: string = "trace-private-tool-output";
	const answer: string = "trace-private-model-output";
	const failure: Error = new Error("trace-private-tool-error");
	const response: Response = Response.json({ results: [{ title: "夹具", url: releaseURL, snippet: payload }] });
	const requests: Request[] = mockTurn(context, response, answer);
	const spans: IObservedSpan[] = [];

	/** 内存处理器无需在 span 开始时采集信息 */
	function start(): void {}

	/**
	 * 保存 SDK 原本会交给导出管道的属性和事件
	 * @param span 实际结束的 OTel span
	 */
	function end(span: IObservedSpan): void {
		spans.push({ name: span.name, attributes: span.attributes, events: span.events });
	}

	/** 内存处理器无需刷新或关闭网络连接 */
	async function flush(): Promise<void> {}

	/** 开启一次真实模型和工具流，网络由 fetch 夹具隔离 */
	function run(): Promise<IRunResult> {
		return runAgent(searchConfig, new SessionHistory(), query, { onToken: start });
	}

	/** 将未脱敏的本地错误交给调用方 */
	function fail(): Promise<never> {
		return Promise.reject(failure);
	}

	/** 触发失败的同一会话轮次 */
	function traceFailure(): Promise<never> {
		return traceTurn("trace-session", fail);
	}

	/** 返回脱敏的网关故障结果，避免通过异常标记追踪 */
	function gatewayFailure(): Promise<TRunOutcome> {
		return Promise.resolve({ gatewayFailure: "网关响应格式无效。" });
	}

	/**
	 * 确定追踪中的轮次是否因网关失败而结束
	 * @param outcome 已脱敏的轮次结果
	 */
	function failedGateway(outcome: TRunOutcome): boolean {
		return "gatewayFailure" in outcome;
	}

	Laminar.initialize({
		projectApiKey: "local-trace-fixture", instrumentModules: {},
		spanProcessor: { onStart: start, onEnd: end, forceFlush: flush, shutdown: flush },
	});
	try {
		const result: IRunResult = await traceTurn("trace-session", run);
		assert.equal(result.text, answer);
		assert.ok((await readToolMessage(requests)).includes(payload));
		await assert.rejects(traceFailure, failure);
		assert.deepEqual(await traceTurn("trace-session", gatewayFailure, failedGateway),
			{ gatewayFailure: "网关响应格式无效。" });
	} finally {
		await Laminar.shutdown();
	}

	const model: IObservedSpan | undefined = spans.find(isModelSpan);
	assert.equal(model?.attributes[LaminarAttributes.REQUEST_MODEL], searchConfig.modelName);
	assert.equal(spans.filter(isFailedTurn).length, 2);
	const exported: string = JSON.stringify(spans);
	for (const text of [payload, answer, failure.message, config.apiKey, query]) {
		assert.ok(!exported.includes(text), "追踪包含会话原文");
	}
}

void test("runAgent 将 webSearch 的版本和 URL 交回模型生成流式答复", searchAndAnswer);
void test("runAgentOutcome 在 SSE 响应中断时返回脱敏错误并跳过历史提交", unexpectedStreamShape);
void test("runAgent 的 OpenAI 兼容网关保留聊天工具且不调用其他网关的搜索", runWithoutSearchCapability);
void test("runAgent 触发 activity_limit 时取消在途 Chat Completions 并返回预算原因", cancelAtActivityLimit);
void test("runAgent 保留 DeepSeek 推理和 webSearch 结果供同一模型的下一轮追问", followUpOnSearch);
void test("runAgent 在 webSearch 返回 HTTP 401 后转发鉴权错误并继续答复", explainUnauthorizedSearch);
void test("runAgent 在 webSearch 期间取消时中止本轮请求", cancelDuringSearch);
void test("runAgent 压缩后保留 AGENTS.md 并可通过 readHistoryItem 找回旧日志", recoverAfterCompaction);
void test("runAgent 将 AGENTS.md 计入预算并拦截超限的 Chat Completions 请求", rejectOversizedInstructions);
void test("Laminar 保留模型步骤统计，工具结果只交回模型且失败原文不进追踪", traceWithoutPayloads);
