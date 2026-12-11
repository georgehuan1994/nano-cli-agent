import { createOpenAI, type OpenAIProvider } from "@ai-sdk/openai";
import { defaultSettingsMiddleware, type LanguageModel, wrapLanguageModel } from "ai";

import type { IOpenAIConfig } from "../types.js";
import { parseContextWindow } from "./context/modelLimits.js";

const REASONING_EFFORTS: readonly IOpenAIConfig["reasoningEffort"][] = [
	"none",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
];

function requireEnv(env: NodeJS.ProcessEnv, name: string): string {
	const value: string = env[name]?.trim() ?? "";
	if (value === "") {
		throw new Error(`请在 .env 中配置 ${name}。`);
	}

	return value;
}

function parseReasoningEffort(value: string | undefined): IOpenAIConfig["reasoningEffort"] {
	const requested: string = value?.trim() ?? "";
	if (requested === "") {
		return "medium";
	}

	const effort: IOpenAIConfig["reasoningEffort"] | undefined = REASONING_EFFORTS.find(
		(candidate): boolean => candidate === requested,
	);
	if (effort === undefined) {
		throw new Error(`OPENAI_REASONING_EFFORT 必须是以下值之一：${REASONING_EFFORTS.join("、")}。`);
	}

	return effort;
}

/**
 * 读取模型网关和可选的网页搜索配置
 * @param env 启动时加载的环境变量
 */
export function readOpenAIConfig(env: NodeJS.ProcessEnv): IOpenAIConfig {
	const endpoint: URL | undefined = URL.parse(requireEnv(env, "OPENAI_BASE_URL")) ?? undefined;
	if (
		!endpoint ||
		!["http:", "https:"].includes(endpoint.protocol) ||
		endpoint.username !== "" ||
		endpoint.password !== "" ||
		endpoint.search !== "" ||
		endpoint.hash !== ""
	) {
		throw new Error("OPENAI_BASE_URL 必须是有效的 HTTP(S) 网关地址，且不能包含用户凭据、查询参数或片段。");
	}

	const path: string = endpoint.pathname.replace(/\/+$/, "").replace(/\/chat\/completions$/, "");
	const apiKey: string = requireEnv(env, "OPENAI_API_KEY");
	if (/^\$\{input:[^}]+\}$/.test(apiKey)) {
		throw new Error("OPENAI_API_KEY 中请填写网关发放的实际密钥。");
	}

	const { OPENAI_CONTEXT_WINDOW: contextWindow, OPENAI_REASONING_EFFORT: reasoningEffort }: NodeJS.ProcessEnv = env;
	const searchApiKey: string | undefined = env["DEEPSEEK_SEARCH_API_KEY"]?.trim();
	return {
		baseURL: `${endpoint.origin}${path}`,
		apiKey,
		...(searchApiKey === undefined || searchApiKey === "" ? {} : { searchApiKey }),
		modelName: requireEnv(env, "OPENAI_MODEL"),
		reasoningEffort: parseReasoningEffort(reasoningEffort),
		contextWindow: parseContextWindow(contextWindow),
	};
}

export function createOpenAIModel({ baseURL, apiKey, modelName, reasoningEffort }: IOpenAIConfig): LanguageModel {
	const openai: OpenAIProvider = createOpenAI({ baseURL, apiKey });
	return wrapLanguageModel({
		model: openai.chat(modelName),
		middleware: defaultSettingsMiddleware({ settings: { providerOptions: { openai: { reasoningEffort } } } }),
	});
}
