import assert from "node:assert/strict";
import { type Mock, test, type TestContext } from "node:test";

import { Laminar, LaminarAttributes } from "@lmnr-ai/lmnr";
import type { ModelMessage } from "ai";

import { traceTurn } from "../laminar.js";
import type { IOpenAIConfig } from "../types.js";
import { type HistoryTurn, SessionHistory } from "./context/sessionHistory.js";
import { type IRunResult, runAgent, type TToolEvent } from "./runAgent.js";
import type { IProjectInstructions } from "./system/projectInstructions.js";
import { TurnBudget, TurnBudgetError } from "./turnBudget.js";

const searchKey: string = "test-search-key";
const config: IOpenAIConfig = {
	baseURL: "https://gateway.example.com/v1",
	apiKey: "test-gateway-key",
	searchApiKey: searchKey,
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
 * 验证未配置搜索时模型仍可回答，请求中也没有搜索声明
 * @param context 拦截所有网络请求的测试上下文
 */
async function runWithoutSearchCredential(context: TestContext): Promise<void> {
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
	const response: IRunResult = await runAgent({ ...config, searchApiKey: undefined }, messages, { onToken });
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
	const pending: Promise<IRunResult> = runAgent(config, messages, { onToken, budget });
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
		streamCompletion({ role: "assistant", tool_calls: [call] }, "tool_calls"),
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
	assert.equal(first.url, `${config.baseURL}/chat/completions`);
	assert.equal(first.headers.get("Authorization"), `Bearer ${config.apiKey}`);
	const firstBody: IChatRequest = await first.json() as IChatRequest;
	assert.partialDeepStrictEqual(firstBody.tools, [{
		type: "function",
		function: {
			name: "webSearch",
			parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
		},
	}]);
	assert.equal(search.url, searchURL);
	assert.equal(search.headers.get("Authorization"), `Bearer ${searchKey}`);
	assert.equal(second.url, first.url);
	const body: IChatRequest = await second.json() as IChatRequest;
	assert.notEqual(body.tool_choice, "none");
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
	const first: IRunResult = await runAgent(config, session, query, { onToken: tokens.push.bind(tokens) });
	assert.equal(first.text, firstAnswer);
	const second: IRunResult = await runAgent(config, session, followUp, { onToken: tokens.push.bind(tokens) });
	assert.equal(second.text, secondURL);
	assert.equal(requests.length, 4);
	const request: Request | undefined = requests.at(-1);
	assert.equal(request?.url, `${config.baseURL}/chat/completions`);
	const body: IChatRequest = await request.json() as IChatRequest;
	const [user, call, result, answer, question]: IChatRequest["messages"] = body.messages.slice(-5);
	assert.deepEqual(user, { role: "user", content: query });
	assert.equal(call?.role, "assistant");
	assert.deepEqual(call.tool_calls, [{
		id: "search-1", type: "function", function: { name: "webSearch", arguments: JSON.stringify({ query }) },
	}]);
	assert.equal(result?.role, "tool");
	assert.equal(result.tool_call_id, "search-1");
	assert.ok(typeof result.content === "string" && result.content.includes(secondURL));
	assert.deepEqual(answer, { role: "assistant", content: firstAnswer });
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
	const response: IRunResult = await runAgent(config, messages, {
		onToolEvent: events.push.bind(events),
		onToken: tokens.push.bind(tokens),
	});

	const content: string = await readToolMessage(requests);
	assert.match(content, /401/);
	assert.match(content, /DeepSeek/i);
	assert.match(content, /DEEPSEEK_SEARCH_API_KEY/);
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
	await assert.rejects(runAgent(config, session, query, {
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
	const toolName: string = "runCommand";
	turn.stage([
		{ role: "assistant", content: [{ type: "tool-call", toolCallId, toolName, input: { command: "pnpm test" } }] },
		{ role: "tool", content: [{
			type: "tool-result", toolCallId, toolName,
			output: { type: "text", value: "通过 ✅\n".repeat(1_200) + expected },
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
	const filler: string = " mango".repeat(4_500);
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
				toolCall(1, "find-log", "searchHistory", { role: "tool", toolName: "runCommand", query: prefix }),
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
	const beforeFailure: HistoryTurn = session.begin([]);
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
	const afterFailure: HistoryTurn = session.begin([]);
	assert.deepEqual(afterFailure.entries, beforeFailure.entries);
	assert.deepEqual(afterFailure.checkpoint, beforeFailure.checkpoint);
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
	await assert.rejects(runAgent(configWithWindow, messages, {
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
		return runAgent(config, messages, { onToken: start });
	}

	/** 将未脱敏的本地错误交给调用方 */
	function fail(): Promise<never> {
		return Promise.reject(failure);
	}

	/** 触发失败的同一会话轮次 */
	function traceFailure(): Promise<never> {
		return traceTurn("trace-session", fail);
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
	} finally {
		await Laminar.shutdown();
	}

	const model: IObservedSpan | undefined = spans.find(isModelSpan);
	assert.equal(model?.attributes[LaminarAttributes.REQUEST_MODEL], config.modelName);
	assert.ok(spans.some(isFailedTurn));
	const exported: string = JSON.stringify(spans);
	for (const text of [payload, answer, failure.message, config.apiKey, query]) {
		assert.ok(!exported.includes(text), "追踪包含会话原文");
	}
}

void test("runAgent 将 webSearch 的版本和 URL 交回模型生成流式答复", searchAndAnswer);
void test("runAgent 未配置 DeepSeek Search 凭据时仅保留聊天与现有工具", runWithoutSearchCredential);
void test("runAgent 触发 activity_limit 时取消在途 Chat Completions 并返回预算原因", cancelAtActivityLimit);
void test("runAgent 保留 webSearch 调用顺序和第二条 URL 供下一轮直接追问", followUpOnSearch);
void test("runAgent 在 webSearch 返回 HTTP 401 后转发鉴权错误并继续答复", explainUnauthorizedSearch);
void test("runAgent 在 webSearch 期间取消时中止本轮请求", cancelDuringSearch);
void test("runAgent 压缩后保留 AGENTS.md 并可通过 readHistoryItem 找回旧日志", recoverAfterCompaction);
void test("runAgent 将 AGENTS.md 计入预算并拦截超限的 Chat Completions 请求", rejectOversizedInstructions);
void test("Laminar 保留模型步骤统计，工具结果只交回模型且失败原文不进追踪", traceWithoutPayloads);
