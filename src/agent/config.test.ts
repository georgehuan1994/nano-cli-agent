import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { APICallError, generateText, type GenerateTextResult, type ToolSet } from "ai";

import type { IOpenAIConfig, TReasoningEffort } from "../types.js";
import { createOpenAIModel, normalizeOpenAIEndpoint } from "./config.js";

const compatible: IOpenAIConfig = {
	baseURL: "https://gateway.example.com/v1", apiKey: "test-key", modelName: "test-model",
	reasoningEffort: "high", maxOutputTokens: 1024,
};

/** 验证配置会清理协议路径并拒绝包含凭据的网关 URL */
function validateSettings(): void {
	assert.equal(normalizeOpenAIEndpoint("https://gateway.example.com/v1/responses/", "baseURL"), compatible.baseURL);
	assert.equal(
		normalizeOpenAIEndpoint("https://gateway.example.com/v1/chat/completions", "baseURL"), compatible.baseURL,
	);
	/** 验证拒绝 URL 中的凭据和参数 */
	function credentialsInUrl(): void {
		normalizeOpenAIEndpoint("https://user:secret@gateway.example.com/v1?key=secret", "baseURL");
	}

	assert.throws(credentialsInUrl, /baseURL/);
}

void test("模型设置规范化 Chat Completions 和 Responses 地址并拒绝 URL 凭据", validateSettings);

/**
 * 确认 OpenAI 兼容网关仍发送普通聊天请求
 * @param context 用于拦截网关请求
 */
async function checkCompatible(context: TestContext): Promise<void> {
	/**
	 * 检查 Chat Completions 请求并返回模拟答复
	 * @param input 请求地址
	 * @param options 请求方法、头和正文
	 */
	async function respond(input: Parameters<typeof fetch>[0], options?: RequestInit): Promise<Response> {
		const request: Request = new Request(input, options);
		assert.equal(request.url, `${compatible.baseURL}/chat/completions`);
		assert.equal(request.headers.get("authorization"), "Bearer test-key");
		assert.partialDeepStrictEqual(await request.json(), { reasoning_effort: "high", max_tokens: 1024 });
		return Response.json({
			id: "test-completion", created: 1, model: compatible.modelName,
			choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
			usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
		});
	}

	context.mock.method(globalThis, "fetch", respond);
	const result: GenerateTextResult<ToolSet, never> = await generateText({
		model: createOpenAIModel(compatible), prompt: "Test", maxRetries: 0,
	});
	assert.equal(result.text, "OK");
}

void test("createOpenAIModel 为兼容网关向 Chat Completions 发送推理和输出上限", checkCompatible);

/**
 * 确认 OpenAI 默认使用 Responses 并避免保存服务端会话
 * @param context 用于拦截网关请求
 */
async function checkResponses(context: TestContext): Promise<void> {
	const config: IOpenAIConfig = { ...compatible, provider: "openai", modelName: "gpt-6.2-sol" };
	/**
	 * 检查 Responses 请求并返回模拟答复
	 * @param input 请求地址
	 * @param options 请求方法、头和正文
	 */
	async function respond(input: Parameters<typeof fetch>[0], options?: RequestInit): Promise<Response> {
		const request: Request = new Request(input, options);
		assert.equal(request.url, `${config.baseURL}/responses`);
		assert.partialDeepStrictEqual(await request.json(), {
			model: config.modelName, reasoning: { effort: "high" }, max_output_tokens: 1024, store: false,
			include: ["reasoning.encrypted_content"],
		});
		return Response.json({
			id: "response_1", created_at: 1, model: config.modelName,
			output: [{
				type: "message", id: "msg_1", role: "assistant",
				content: [{ type: "output_text", text: "OK", annotations: [] }],
			}],
			usage: { input_tokens: 1, output_tokens: 1 },
		});
	}

	context.mock.method(globalThis, "fetch", respond);
	const result: GenerateTextResult<ToolSet, never> = await generateText({
		model: createOpenAIModel(config), prompt: "Test", maxRetries: 0,
	});
	assert.equal(result.text, "OK");
}

void test("createOpenAIModel 为 OpenAI 使用无状态 Responses 和 reasoning effort", checkResponses);

/**
 * 验证 DeepSeek 推理的关闭开关及档位映射
 * @param context 用于拦截网关请求
 */
async function checkDeepSeek(context: TestContext): Promise<void> {
	const config: IOpenAIConfig = { ...compatible, provider: "deepseek", modelName: "deepseek-flash" };
	const requests: unknown[] = [];
	/**
	 * 记录 DeepSeek 模型请求并返回模拟答复
	 * @param input 请求地址
	 * @param options 请求方法、头和正文
	 */
	async function respond(input: Parameters<typeof fetch>[0], options?: RequestInit): Promise<Response> {
		const request: Request = new Request(input, options);
		assert.equal(request.url, `${config.baseURL}/chat/completions`);
		requests.push(await request.json());
		return Response.json({
			id: "test-completion", created: 1, model: config.modelName,
			choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
		});
	}

	context.mock.method(globalThis, "fetch", respond);
	await generateText({
		model: createOpenAIModel({ ...config, reasoningEffort: "none" }), prompt: "Test", maxRetries: 0,
	});
	await generateText({
		model: createOpenAIModel({ ...config, reasoningEffort: "xhigh" }), prompt: "Test", maxRetries: 0,
	});
	assert.partialDeepStrictEqual(requests[0], { thinking: { type: "disabled" }, max_tokens: 1024 });
	assert.doesNotMatch(JSON.stringify(requests[0]), /reasoning_effort/);
	assert.partialDeepStrictEqual(requests[1], { thinking: { type: "enabled" }, reasoning_effort: "high" });
}

void test("createOpenAIModel 用 DeepSeek thinking 关闭推理并按官方映射转换 xhigh", checkDeepSeek);

/**
 * 核验兼容网关的 GPT 和 DeepSeek 模型发送各自 Chat 格式和原样推理档位
 * @param context 用于拦截兼容网关请求
 */
async function checkCustomProviderModels(context: TestContext): Promise<void> {
	const baseURL: string = "https://custom-provider.example.invalid/gateway/v1";
	const requests: unknown[] = [];
	const gpt: readonly string[] = ["gpt-6.2-astra", "gpt-6.2-sol"];
	const deepseek: readonly string[] = ["deepseek-v4.1-flash", "deepseek-v4-pro"];
	const levels: readonly TReasoningEffort[] = ["low", "medium", "high", "xhigh"];
	/**
	 * 拦截同一兼容网关地址下的所有 SDK 请求
	 * @param input 请求目标
	 * @param init 请求选项
	 */
	async function respond(input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> {
		const request: Request = new Request(input, init);
		assert.equal(request.url, `${baseURL}/chat/completions`);
		assert.equal(request.headers.get("authorization"), "Bearer test-key");
		requests.push(await request.json());
		return Response.json({
			id: "custom-provider-test", created: 1, model: "test-model",
			choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
		});
	}

	context.mock.method(globalThis, "fetch", respond);
	for (const modelName of [...gpt, ...deepseek]) {
		const deepseekChat: boolean = deepseek.includes(modelName);
		for (const reasoningEffort of levels) {
			const model: ReturnType<typeof createOpenAIModel> = createOpenAIModel({
				...compatible, baseURL, provider: "openai-compatible", apiType: "chat-completions",
				modelName, deepseekChat, reasoningEffort,
			});
			const result: GenerateTextResult<ToolSet, never> = await generateText({ model, prompt: "Test", maxRetries: 0 });
			assert.equal(result.text, "OK");
			const body: unknown = requests.at(-1);
			assert.partialDeepStrictEqual(body, {
				model: modelName, reasoning_effort: reasoningEffort,
				...(deepseekChat ? { max_tokens: 1024 } : { max_completion_tokens: 1024 }),
			});
			assert.doesNotMatch(JSON.stringify(body), /"thinking"|test-key/);
		}
	}

	assert.equal(requests.length, 16);
}

void test("兼容网关上的四款模型共用 Chat Completions 端点并原样发送 low 至 xhigh", checkCustomProviderModels);

/**
 * 防止评估记录收到包含模型密钥的上游错误正文
 * @param context 用于拦截网关请求
 */
async function maskGatewayPayload(context: TestContext): Promise<void> {
	/** 返回模拟上游泄露的假凭据 */
	function rejectRequest(): Promise<Response> {
		return Promise.resolve(Response.json({ error: { message: `Invalid key: ${compatible.apiKey}` } }, { status: 401 }));
	}

	/**
	 * 检查 SDK 传递的异常仅保留安全的诊断字段
	 * @param error 非流式模型请求最终抛出的错误
	 */
	function checkError(error: unknown): boolean {
		assert.ok(APICallError.isInstance(error));
		assert.equal(error.statusCode, 401);
		assert.doesNotMatch(error.message + JSON.stringify(error), /test-key|Invalid key/);
		assert.equal(error.cause, undefined);
		return true;
	}

	context.mock.method(globalThis, "fetch", rejectRequest);
	await assert.rejects(generateText({
		model: createOpenAIModel(compatible), prompt: "Test", maxRetries: 0,
	}), checkError);
}

void test("createOpenAIModel 向评估保留 HTTP 状态并清理包含 API Key 的错误原文", maskGatewayPayload);
