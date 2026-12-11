import assert from "node:assert/strict";
import { test } from "node:test";

import { generateText, type GenerateTextResult, type ToolSet } from "ai";

import type { IOpenAIConfig } from "../types.js";
import { createOpenAIModel, readOpenAIConfig } from "./config.js";

const environment: NodeJS.ProcessEnv = {
	OPENAI_BASE_URL: "https://gateway.example.com/v1",
	OPENAI_API_KEY: "test-key",
	OPENAI_MODEL: "o3-mini",
};

/** 验证搜索凭据独立读取，缺少时仍保留聊天配置 */
function readSearchCredential(): void {
	assert.equal(readOpenAIConfig(environment).searchApiKey, undefined);
	assert.equal(readOpenAIConfig({ ...environment, DEEPSEEK_SEARCH_API_KEY: " " }).searchApiKey, undefined);
	const config: IOpenAIConfig = readOpenAIConfig({ ...environment, DEEPSEEK_SEARCH_API_KEY: " test-search-key " });
	assert.equal(config.searchApiKey, "test-search-key");
	assert.equal(config.apiKey, environment["OPENAI_API_KEY"]);
}

void test("readOpenAIConfig 分别读取聊天和 DeepSeek Search 凭据", readSearchCredential);

void test("模型推理强度默认 medium，拒绝未知值", (): void => {
	assert.equal(readOpenAIConfig(environment).reasoningEffort, "medium");
	assert.equal(readOpenAIConfig({ ...environment, OPENAI_REASONING_EFFORT: " " }).reasoningEffort, "medium");
	assert.throws((): void => {
		readOpenAIConfig({ ...environment, OPENAI_REASONING_EFFORT: "invalid" });
	}, /OPENAI_REASONING_EFFORT/);
});

void test("共享模型把配置的推理强度传给 Chat Completions", async (context): Promise<void> => {
	const config: IOpenAIConfig = readOpenAIConfig({ ...environment, OPENAI_REASONING_EFFORT: " high " });
	context.mock.method(
		globalThis,
		"fetch",
		async (input: Parameters<typeof fetch>[0], options?: RequestInit): Promise<Response> => {
			const request: Request = new Request(input, options);
			assert.equal(request.url, "https://gateway.example.com/v1/chat/completions");
			const body: { reasoning_effort?: unknown } | undefined = (await request.json()) as
				| { reasoning_effort?: unknown }
				| undefined;
			assert.equal(body?.reasoning_effort, "high");
			return Response.json({
				id: "test-completion",
				created: 1,
				model: config.modelName,
				choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
				usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
			});
		},
	);
	const { text }: GenerateTextResult<ToolSet, never> = await generateText({
		model: createOpenAIModel(config),
		prompt: "Test",
		maxRetries: 0,
	});
	assert.equal(text, "OK");
});
