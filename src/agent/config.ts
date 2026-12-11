import { createOpenAI, type OpenAIProvider } from "@ai-sdk/openai";
import { defaultSettingsMiddleware, type LanguageModel, wrapLanguageModel } from "ai";

import type { IOpenAIConfig, TReasoningEffort } from "../types.js";
import { parseContextWindow } from "./context/modelLimits.js";

const REASONING_EFFORTS: readonly TReasoningEffort[] = [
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

/**
 * 核验模型支持的推理档位，省略时使用 medium
 * @param value 来自配置的推理档位
 * @param setting 用于定位错误的配置字段
 */
export function parseReasoningEffort(value: string | undefined, setting: string): TReasoningEffort {
	const requested: string = value?.trim() ?? "";
	if (requested === "") {
		return "medium";
	}

	/**
	 * 匹配配置中的推理档位
	 * @param candidate 支持的推理档位
	 */
	function matches(candidate: TReasoningEffort): boolean {
		return candidate === requested;
	}

	const effort: TReasoningEffort | undefined = REASONING_EFFORTS.find(matches);
	if (effort === undefined) {
		throw new Error(`${setting} 必须是以下值之一：${REASONING_EFFORTS.join("、")}。`);
	}

	return effort;
}

/**
 * 核验网关地址并去掉现有 Chat Completions 路径
 * @param address 配置中的原始网关地址
 * @param setting 用于定位错误的配置字段
 */
export function normalizeOpenAIEndpoint(address: string, setting: string): string {
	const endpoint: URL | undefined = URL.parse(address) ?? undefined;
	if (
		!endpoint ||
		!["http:", "https:"].includes(endpoint.protocol) ||
		endpoint.username !== "" ||
		endpoint.password !== "" ||
		endpoint.search !== "" ||
		endpoint.hash !== ""
	) {
		throw new Error(`${setting} 必须是有效的 HTTP(S) 网关地址，且不能包含用户凭据、查询参数或片段。`);
	}

	const path: string = endpoint.pathname.replace(/\/+$/, "").replace(/\/chat\/completions$/, "");
	return `${endpoint.origin}${path}`;
}

/**
 * 读取单独配置的 DeepSeek Search 凭据
 * @param env 启动时加载的环境变量
 */
export function readSearchApiKey(env: NodeJS.ProcessEnv): string | undefined {
	const value: string | undefined = env["DEEPSEEK_SEARCH_API_KEY"]?.trim();
	return value === "" ? undefined : value;
}

/**
 * 读取模型网关和可选的网页搜索配置
 * @param env 启动时加载的环境变量
 */
export function readOpenAIConfig(env: NodeJS.ProcessEnv): IOpenAIConfig {
	const baseURL: string = normalizeOpenAIEndpoint(requireEnv(env, "OPENAI_BASE_URL"), "OPENAI_BASE_URL");
	const apiKey: string = requireEnv(env, "OPENAI_API_KEY");
	if (/^\$\{input:[^}]+\}$/.test(apiKey)) {
		throw new Error("OPENAI_API_KEY 中请填写网关发放的实际密钥。");
	}

	const { OPENAI_CONTEXT_WINDOW: contextWindow, OPENAI_REASONING_EFFORT: reasoningEffort }: NodeJS.ProcessEnv = env;
	const searchApiKey: string | undefined = readSearchApiKey(env);
	return {
		baseURL,
		apiKey,
		...(searchApiKey === undefined ? {} : { searchApiKey }),
		modelName: requireEnv(env, "OPENAI_MODEL"),
		reasoningEffort: parseReasoningEffort(reasoningEffort, "OPENAI_REASONING_EFFORT"),
		contextWindow: parseContextWindow(contextWindow),
	};
}

/**
 * 创建供本轮请求和上下文压缩复用的 Chat Completions 模型
 * @param config 已校验的网关和模型配置
 */
export function createOpenAIModel({ baseURL, apiKey, modelName, reasoningEffort }: IOpenAIConfig): LanguageModel {
	const openai: OpenAIProvider = createOpenAI({ baseURL, apiKey });
	const model: LanguageModel = openai.chat(modelName);
	if (reasoningEffort === undefined) {
		return model;
	}

	return wrapLanguageModel({
		model,
		middleware: defaultSettingsMiddleware({ settings: { providerOptions: { openai: { reasoningEffort } } } }),
	});
}
