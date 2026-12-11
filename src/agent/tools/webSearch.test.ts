import assert from "node:assert/strict";
import { once } from "node:events";
import { type Mock, test, type TestContext } from "node:test";

import { asSchema, type LanguageModelUsage, type Schema, type ToolCallOptions } from "ai";

import { TurnBudget } from "../turnBudget.js";
import { createWebSearchTool, type IWebSearchTool } from "./webSearch.js";

const search: IWebSearchTool | undefined = createWebSearchTool({
	provider: "deepseek", baseURL: "https://api.deepseek.com/v1", apiKey: "mock-search-key",
	modelName: "deepseek-flash", webSearch: true,
});
assert.ok(search);
const deepSeekSearch: IWebSearchTool = search;
const options: ToolCallOptions = { toolCallId: "test-search", messages: [] };

/** 验证通过 AI SDK 校验的查询已去掉首尾空白，字数按 Unicode 码点计算 */
async function checkQuerySchema(): Promise<void> {
	const schema: Schema = asSchema(deepSeekSearch.inputSchema);
	assert.ok(schema.validate);
	for (const query of ["搜", "🔍".repeat(128)]) {
		assert.deepEqual(await schema.validate({ query: `  ${query}\n` }), { success: true, value: { query } });
	}

	for (const query of ["", " \t", "🔍".repeat(129)]) {
		assert.equal((await schema.validate({ query })).success, false);
	}
}

void test("webSearch 允许 1 到 128 个 Unicode 码点并拒绝空白查询", checkQuerySchema);

/**
 * 验证 API 请求和返回给模型的结果数量、顺序与长度
 * @param context 用于替换网络请求
 */
async function checkRequestAndResults(context: TestContext): Promise<void> {
	const prefix: string = "索".repeat(299);
	const otherResults: Awaited<ReturnType<typeof deepSeekSearch.execute>>["results"] = [
		{ title: "较早发布", url: "https://example.com/a", snippet: "第二条" },
		{ title: "第三条", url: "https://example.com/c", snippet: "3" },
		{ title: "第四条", url: "https://example.com/d", snippet: "4" },
		{ title: "第五条", url: "https://example.com/e", snippet: "5" },
		{ title: "第六条", url: "https://example.com/f", snippet: "6" },
	];
	/** 返回超过工具限制的搜索结果 */
	function respond(): Promise<Response> {
		return Promise.resolve(Response.json({
			results: [
				{ title: "晚些发布", url: "https://example.com/z", snippet: `${prefix}🌍!`, content: "额外正文" },
				...otherResults,
			],
		}));
	}

	const fetchMock: Mock<typeof fetch> = context.mock.method(globalThis, "fetch", respond);
	const query: string = "TypeScript 发布说明";
	assert.deepEqual(await deepSeekSearch.execute({ query }, options), {
		results: [
			{ title: "晚些发布", url: "https://example.com/z", snippet: `${prefix}🌍` },
			...otherResults.slice(0, 4),
		],
	});
	assert.equal(fetchMock.mock.callCount(), 1);
	const [call]: typeof fetchMock.mock.calls = fetchMock.mock.calls;
	assert.ok(call);
	const request: Request = new Request(...call.arguments);
	assert.equal(request.url, "https://api.deepseek.com/v1/tools/search");
	assert.equal(request.method, "POST");
	assert.equal(request.headers.get("authorization"), "Bearer mock-search-key");
	assert.equal(request.headers.get("content-type"), "application/json");
	assert.deepEqual(await request.json(), { query, count: 5, need_content: false });
}

void test("webSearch 向 DeepSeek 提交查询并保序保留前 5 条与 300 个码点的摘要", checkRequestAndResults);

/**
 * 验证没有命中时依然返回有效结果对象
 * @param context 用于替换网络请求
 */
async function checkEmptyResults(context: TestContext): Promise<void> {
	/** 返回空的 DeepSeek 查询结果 */
	function respond(): Promise<Response> {
		return Promise.resolve(Response.json({ results: [] }));
	}

	context.mock.method(globalThis, "fetch", respond);
	assert.deepEqual(await deepSeekSearch.execute({ query: "空结果" }, options), { results: [] });
}

void test("webSearch 查询无命中时返回空 results", checkEmptyResults);

/** 阻止缺少模拟响应的请求访问网络 */
function unexpectedFetch(): never {
	throw new Error("测试收到意外的 fetch 请求");
}

/**
 * 验证服务拒绝访问或限流时保留状态码且不转发上游正文
 * @param context 用于替换网络请求
 */
async function checkHttpErrors(context: TestContext): Promise<void> {
	const fetchMock: Mock<typeof fetch> = context.mock.method(globalThis, "fetch", unexpectedFetch);
	for (const status of [401, 429]) {
		/** 返回带模拟私有信息的错误响应 */
		function respond(): Promise<Response> {
			return Promise.resolve(new Response("mock-private-error", { status }));
		}

		/**
		 * 检查工具错误只包含诊断所需的公开信息
		 * @param error 工具抛出的异常
		 */
		function checkError(error: unknown): boolean {
			assert.ok(error instanceof Error);
			assert.match(error.message, new RegExp(String(status)));
			assert.doesNotMatch(error.message, /mock-private-error|mock-search-key/);
			return true;
		}

		fetchMock.mock.mockImplementationOnce(respond);
		await assert.rejects(deepSeekSearch.execute({ query: "HTTP 错误" }, options), checkError);
	}
}

void test("webSearch 区分 HTTP 401 鉴权失败和 429 限流", checkHttpErrors);

/**
 * 验证语法或结构无效的响应不会被误报为无命中
 * @param context 用于替换网络请求
 */
async function checkMalformedResponses(context: TestContext): Promise<void> {
	const fetchMock: Mock<typeof fetch> = context.mock.method(globalThis, "fetch", unexpectedFetch);
	const invalidUrl: string = JSON.stringify({ results: [{ title: "网页", url: "file:///wrong", snippet: "摘要" }] });
	for (const body of ["broken", "{}", invalidUrl]) {
		/** 返回指定的无效数据 */
		function respond(): Promise<Response> {
			return Promise.resolve(new Response(body));
		}

		fetchMock.mock.mockImplementationOnce(respond);
		await assert.rejects(deepSeekSearch.execute({ query: "错误格式" }, options), /格式|无效/);
	}
}

void test("webSearch 拒绝无效 JSON、结构与非 HTTP 链接", checkMalformedResponses);

/**
 * 模拟等待网络响应时由 fetch 传递中止原因
 * @param input 搜索请求的地址
 * @param init 请求配置，包含工具传给 fetch 的信号
 */
async function waitForAbort(input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> {
	const { signal }: Request = new Request(input, init);
	if (!signal.aborted) {
		await once(signal, "abort");
	}

	signal.throwIfAborted();
	throw new Error("测试请求未收到中止信号");
}

/**
 * 验证超时信号会中止进行中的 fetch
 * @param context 用于替换请求和超时信号
 */
async function checkTimeout(context: TestContext): Promise<void> {
	const controller: AbortController = new AbortController();
	/** 在测试中触发超时 */
	function expire(): void {
		controller.abort(new DOMException("模拟超时", "TimeoutError"));
	}

	/** 返回可直接触发的超时信号 */
	function timeout(): AbortSignal {
		queueMicrotask(expire);
		return controller.signal;
	}

	const timeoutMock: Mock<typeof AbortSignal.timeout> = context.mock.method(AbortSignal, "timeout", timeout);
	context.mock.method(globalThis, "fetch", waitForAbort);
	await assert.rejects(deepSeekSearch.execute({ query: "搜索超时" }, options), /超时/);
	assert.deepEqual(timeoutMock.mock.calls[0]?.arguments, [10_000]);
}

void test("webSearch 的 10 秒超时信号中止 fetch 并报告超时", checkTimeout);

/**
 * 验证请求前和请求中的取消都能终止搜索
 * @param context 用于替换网络请求
 */
async function checkCancellation(context: TestContext): Promise<void> {
	const controller: AbortController = new AbortController();
	/** 模拟用户在 fetch 等待响应时取消搜索 */
	function cancel(): void {
		controller.abort();
	}

	/**
	 * 将用户取消排在网络请求开始之后
	 * @param input 搜索请求的地址
	 * @param init 请求配置，包含工具传给 fetch 的信号
	 */
	function cancelDuringFetch(input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> {
		queueMicrotask(cancel);
		return waitForAbort(input, init);
	}

	context.mock.method(globalThis, "fetch", cancelDuringFetch);
	const callOptions: ToolCallOptions = { ...options, abortSignal: controller.signal };
	await assert.rejects(deepSeekSearch.execute({ query: "进行中取消" }, callOptions), /取消/);
	await assert.rejects(deepSeekSearch.execute({ query: "开始前已取消" }, callOptions), /取消/);
}

void test("webSearch 响应执行前或 fetch 进行中的主动取消", checkCancellation);

/**
 * 检查 OpenAI 只把查询交给当前模型，并返回 Responses 的实际引用
 * @param context 用于拦截网关请求
 */
async function checkOpenAISearch(context: TestContext): Promise<void> {
	const baseURL: string = "https://openai.example.com/v1";
	const modelName: string = "gpt-6.2-sol";
	const budget: TurnBudget = new TurnBudget();
	const usages: LanguageModelUsage[] = [];
	const citationURL: string = "https://example.com/releases";
	const query: string = "当前版本";
	/**
	 * 收集附加请求的 token 用量
	 * @param usage SDK 解析的用量
	 */
	function recordUsage(usage: LanguageModelUsage): void {
		usages.push(usage);
	}

	/**
	 * 验证 OpenAI Requests 使用搜索工具并模拟重复和非 HTTP 引用
	 * @param input SDK 使用的端点
	 * @param init 请求选项
	 */
	async function respond(input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> {
		const request: Request = new Request(input, init);
		assert.equal(request.url, `${baseURL}/responses`);
		assert.equal(request.headers.get("authorization"), "Bearer mock-openai-key");
		const body: unknown = await request.json();
		assert.partialDeepStrictEqual(body, {
			model: modelName, tools: [{ type: "web_search" }], tool_choice: "required", store: false,
		});
		assert.match(JSON.stringify(body), new RegExp(query));
		assert.doesNotMatch(JSON.stringify(body), /private-conversation/);
		const citation: object = {
			type: "url_citation", start_index: 0, end_index: 1, url: citationURL, title: "发行记录",
		};
		return Response.json({
			id: "response_1", created_at: 1, model: modelName,
			output: [{
				type: "message", id: "msg_1", role: "assistant", content: [{
					type: "output_text", text: "当前版本为 8.7.6",
					annotations: [citation, citation, { ...citation, url: "file:///local" }],
				}],
			}],
			usage: { input_tokens: 10, output_tokens: 11 },
		});
	}

	context.mock.method(globalThis, "fetch", respond);
	const tool: IWebSearchTool | undefined = createWebSearchTool({
		provider: "openai", baseURL, apiKey: "mock-openai-key", modelName, webSearch: true,
	}, budget, recordUsage);
	assert.ok(tool);
	try {
		assert.deepEqual(await tool.execute({ query }, {
			...options, messages: [{ role: "user", content: "private-conversation" }],
		}), {
			results: [{ title: "发行记录", url: citationURL }], summary: "当前版本为 8.7.6",
		});
		assert.equal(budget.snapshot().requests, 1);
		assert.partialDeepStrictEqual(usages, [{ inputTokens: 10, outputTokens: 11, totalTokens: 21 }]);
	} finally {
		budget.finish();
	}
}

void test("webSearch 使用选定 OpenAI 模型的 Responses 搜索并保留结构化引用", checkOpenAISearch);
