import assert from "node:assert/strict";
import { type Mock, test, type TestContext } from "node:test";

import { streamText, type StreamTextResult, tool, type ToolSet } from "ai";
import { z } from "zod";

import { createOpenAIModel } from "./config.js";
import { normalizeCompatibleDeepSeekStream } from "./deepSeekStream.js";

/**
 * 分割 SSE 每个字节，覆盖 UTF-8 字符和 CRLF 横跨网络分片时的解码
 * @param source 模拟网关给出的事件流
 */
function streamedResponse(source: string): Response {
	const bytes: Uint8Array = new TextEncoder().encode(source);
	let offset: number = 0;
	/**
	 * 模拟下一次读取返回一个字节或结束
	 * @param controller 提供响应数据的流控制器
	 */
	function pull(controller: ReadableStreamDefaultController<Uint8Array>): void {
		if (offset === bytes.length) {
			controller.close();
			return;
		}

		controller.enqueue(bytes.subarray(offset, ++offset));
	}

	const headers: Headers = new Headers({ "content-type": "text/event-stream; charset=utf-8" });
	return new Response(new ReadableStream({ pull }), { headers });
}

/**
 * 核验只移除空工具类型，终止标记绕过 JSON 解析并原样转发
 * @param context 记录 JSON 解析调用的测试上下文
 */
async function preserveEvents(context: TestContext): Promise<void> {
	const parse: Mock<typeof JSON.parse> = context.mock.method(JSON, "parse");
	const toolDelta: string = "{\"choices\":[{\"delta\":{\"content\":\"\",\"tool_calls\":["
		+ "{\"index\":0,\"type\":\"\",\"function\":{\"arguments\":\"中文\"}},"
		+ "{\"index\":1,\"type\":\"unexpected\",\"function\":{\"arguments\":\"\"}}]}}]}";
	const response: Response = streamedResponse(`: keep-alive\r\nevent: message\r\nid: 9\r\ndata: ${toolDelta}\r\n\r\n`
		+ "data: {\n"
		+ "data: \"error\":{\"message\":\"请求失败\"}}\n\ndata: wrong json\n\ndata: [DONE]\n\n");
	const output: string = await normalizeCompatibleDeepSeekStream(response).text();
	assert.match(output, /event: message\nid: 9\n/);
	assert.match(output, /"index":0,"function":\{"arguments":"中文"\}/);
	assert.match(output, /"index":1,"type":"unexpected"/);
	assert.match(output, /"content":""/);
	assert.match(output, /data: \{\ndata: "error":\{"message":"请求失败"\}\}/);
	assert.match(output, /data: wrong json\n\ndata: \[DONE\]\n\n$/);
	for (const call of parse.mock.calls) {
		assert.notEqual(call.arguments[0], "[DONE]", "正常结束标记不能触发 JSON 解析异常");
	}
}

void test("DeepSeek SSE 保留 Unicode 和错误事件，DONE 直接转发且不解析为 JSON", preserveEvents);

/** 核验非 SSE 和 HTTP 错误保留原始响应 */
function preserveOtherResponses(): void {
	const json: Response = Response.json({ choices: [] });
	const failed: Response = new Response("server response", {
		status: 401, headers: { "content-type": "text/event-stream" },
	});
	assert.equal(normalizeCompatibleDeepSeekStream(json), json);
	assert.equal(normalizeCompatibleDeepSeekStream(failed), failed);
}

void test("DeepSeek SSE 兼容处理保留非流式 JSON 与 HTTP 401 响应", preserveOtherResponses);

/**
 * 模拟兼容网关工具调用的初始分片和后续空类型分片
 * @param delta 模型输出或工具参数增量
 * @param finishReason 网关报告的结束原因
 */
function chunk(delta: object, finishReason?: string): string {
	return `data: ${JSON.stringify({
		id: "custom-provider-test", object: "chat.completion.chunk", model: "deepseek-v4.1-flash", created: 1,
		choices: [{ index: 0, delta, finish_reason: finishReason }],
	})}\r\n\r\n`;
}

/**
 * 经真实 SDK 解码分片，在未设置 effort 时也完整执行工具
 * @param context 拦截兼容网关请求的测试上下文
 */
async function streamCustomProviderToolCall(context: TestContext): Promise<void> {
	/**
	 * 核验请求不添加厂商默认值，返回按参数分片的模拟响应
	 * @param input SDK 使用的网关请求地址
	 * @param init SDK 提供的调用参数
	 */
	async function respond(input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> {
		const request: Request = new Request(input, init);
		assert.equal(request.url, "https://custom-provider.example.invalid/v1/chat/completions");
		assert.equal(request.redirect, "error");
		assert.doesNotMatch(await request.text(), /reasoning_effort/);
		return streamedResponse(": ping\r\n"
			+ chunk({ role: "assistant", content: "正在处理中文" })
			+ chunk({ tool_calls: [{ index: 0, id: "tool_1", type: "function", function: { name: "echo" } }] })
			+ chunk({ tool_calls: [{ index: 0, type: "", function: { arguments: "{\"value\":\"中" } }] })
			+ chunk({ tool_calls: [{ index: 0, type: "", function: { arguments: "文\"}" } }] })
			+ chunk({}, "tool_calls") + "data: [DONE]\r\n\r\n");
	}

	/**
	 * 原样返回 SDK 对工具增量拼装出的参数
	 * @param input SDK 组装完成的参数
	 */
	function echo(input: {
		/** 应完整回传的文本 */
		value: string;
	}): Promise<string> {
		return Promise.resolve(input.value);
	}

	context.mock.method(globalThis, "fetch", respond);
	const tools = { echo: tool({ inputSchema: z.object({ value: z.string() }), execute: echo }) } satisfies ToolSet;
	const result: StreamTextResult<typeof tools, never> = streamText({
		model: createOpenAIModel({
			baseURL: "https://custom-provider.example.invalid/v1", apiKey: "synthetic-key", modelName: "deepseek-v4.1-flash",
			provider: "openai-compatible", apiType: "chat-completions", deepseekChat: true,
		}), tools, prompt: "回传中文", maxRetries: 0,
	});
	assert.equal(await result.text, "正在处理中文");
	assert.partialDeepStrictEqual(await result.toolResults, [{ toolCallId: "tool_1", output: "中文" }]);
}

void test("兼容 DeepSeek 网关未选择 reasoningEffort 时仍拼装空 type 工具增量", streamCustomProviderToolCall);
