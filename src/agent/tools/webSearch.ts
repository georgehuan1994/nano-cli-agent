import { createOpenAI, type OpenAIProvider } from "@ai-sdk/openai";
import {
	APICallError, generateText, type GenerateTextResult, JSONParseError, type LanguageModelUsage, type Tool,
	type ToolCallOptions, type ToolSet, TypeValidationError,
} from "ai";
import { z } from "zod";

import type { IOpenAIConfig } from "../../types.js";
import { modelApiType } from "../config.js";
import { ModelRequests } from "../modelRequests.js";
import type { TurnBudget } from "../turnBudget.js";

interface IWebSearchInput {
	/** 描述本次检索目标的关键词或问题 */
	query: string;
}

interface IWebSearchResult {
	/** 来源网页的标题 */
	title: string;
	/** 可供用户查看的 HTTP(S) 来源链接 */
	url: string;
	/** 搜索服务提供的网页摘要，未返回时省略 */
	snippet?: string;
}

interface IWebSearchOutput {
	/** 按搜索服务的相关性顺序排列的结果，零命中时为空数组 */
	results: IWebSearchResult[];
	/** 搜索服务结合来源生成的简短概述 */
	summary?: string;
}

interface IDeepSeekSearchOutput {
	/** DeepSeek 返回的带必填摘要的搜索结果 */
	results: Required<IWebSearchResult>[];
}

export interface IWebSearchTool {
	/** 告知模型何时发起搜索 */
	description: string;
	/** SDK 用于校验模型生成的搜索参数 */
	inputSchema: z.ZodType<IWebSearchInput>;
	/**
	 * 请求当前模型的搜索服务并返回可引用的来源
	 * @param input 本次搜索的参数
	 * @param options SDK 提供的调用上下文
	 */
	execute(input: IWebSearchInput, options: ToolCallOptions): Promise<IWebSearchOutput>;
}

const MAX_RESULTS: number = 5;
const MAX_SNIPPET_LENGTH: number = 300;
const MAX_SUMMARY_LENGTH: number = 1_200;
const DEEPSEEK_TIMEOUT_MS: number = 10_000;
const OPENAI_TIMEOUT_MS: number = 30_000;
const httpURL: z.ZodURL = z.url({ protocol: /^https?$/u });

/**
 * 按 Unicode 码点检查 DeepSeek 查询长度上限
 * @param query 已去除首尾空白的搜索词
 */
function isWithinQueryLimit(query: string): boolean {
	return Array.from(query).length <= 128;
}

const inputSchema: z.ZodType<IWebSearchInput> = z.object({
	query: z.string().trim().min(1).refine(isWithinQueryLimit, "搜索词最多为 128 个字符")
		.describe("用于网页搜索的关键词或问题，去除首尾空白后为 1 至 128 个 Unicode 字符"),
});

const deepSeekResponse: z.ZodType<IDeepSeekSearchOutput> = z.object({
	results: z.array(z.object({
		title: z.string(),
		url: httpURL,
		snippet: z.string(),
	})),
});

/**
 * 判断有效模型是否声明了已实现的搜索能力
 * @param config 当前可用的模型配置
 */
export function canSearchWeb(config: IOpenAIConfig | undefined): boolean {
	return config?.webSearch === true && (config.provider === "openai" || config.provider === "deepseek"
		|| modelApiType(config) === "responses");
}

/**
 * 限制发给模型的 DeepSeek 网页摘要长度，保留完整的 Unicode 码点
 * @param result 已校验并去除服务商扩展字段的搜索结果
 */
function limitSnippet(result: z.infer<typeof deepSeekResponse>["results"][number]): IWebSearchResult {
	return { ...result, snippet: Array.from(result.snippet).slice(0, MAX_SNIPPET_LENGTH).join("") };
}

/**
 * 将服务端状态码转换为工具错误，避免向模型暴露响应正文
 * @param service 对应服务商的显示名称
 * @param status 搜索服务返回的 HTTP 状态码
 */
function httpError(service: string, status: number): Error {
	if (status === 401) {
		return new Error(`${service} 搜索鉴权失败（HTTP 401），请检查当前模型网关的 API Key。`);
	}

	if (status === 429) {
		return new Error(`${service} 搜索已达限流阈值（HTTP 429），请稍后重试。`);
	}

	return new Error(`${service} 搜索失败（HTTP ${String(status)}）。`);
}

/**
 * 生成可展示的请求错误，避免网络异常的详情泄露凭据或响应正文
 * @param service 对应服务商的显示名称
 * @param error 网络请求或 JSON 解析抛出的异常
 * @param cancelled 当前 Agent 请求是否已取消
 * @param timedOut 搜索是否已超过时限
 */
function searchRequestError(service: string, error: unknown, cancelled: boolean, timedOut: boolean): Error {
	if (cancelled) {
		return new Error("网页搜索已取消。");
	}

	if (timedOut) {
		return new Error(`${service} 搜索超时，请稍后重试。`);
	}

	if (APICallError.isInstance(error) && error.statusCode !== undefined && error.statusCode >= 400) {
		return httpError(service, error.statusCode);
	}

	if (error instanceof SyntaxError || JSONParseError.isInstance(error) || TypeValidationError.isInstance(error)) {
		return new Error(`${service} 搜索响应格式无效。`);
	}

	return new Error(`${service} 搜索网络请求失败，请检查网络连接。`);
}

/**
 * 使用模型的网关凭据向 DeepSeek 查询结构化网页结果
 * @param config 当前模型已校验的网关和凭据
 * @param query 模型提供的搜索词
 * @param signal 合并后的超时和取消信号
 * @param timeout 用于区分超时的信号
 * @param cancelled 用于区分用户或轮次取消的信号
 * @param requests 记录独立于模型配额的搜索请求
 */
async function searchDeepSeek(
	config: IOpenAIConfig, query: string, signal: AbortSignal, timeout: AbortSignal, cancelled: AbortSignal | undefined,
	requests: ModelRequests,
): Promise<IWebSearchOutput> {
	let response: Response;
	let body: unknown;
	try {
		signal.throwIfAborted();
		const send: typeof fetch = requests.sender("search-http");
		response = await send(`${config.baseURL.replace(/\/v1$/, "")}/v1/tools/search`, {
			method: "POST", redirect: "error",
			headers: { Authorization: `Bearer ${config.apiKey}`, "Content-Type": "application/json" },
			body: JSON.stringify({ query, count: MAX_RESULTS, need_content: false }),
			signal,
		});
		if (response.ok) {
			body = await response.json();
		} else {
			// 释放未读取的错误响应，不把服务端错误正文交给模型
			await response.body?.cancel();
		}
	} catch (error) {
		throw searchRequestError("DeepSeek", error, cancelled?.aborted === true, timeout.aborted);
	}

	if (!response.ok) {
		throw httpError("DeepSeek", response.status);
	}

	const parsed: ReturnType<typeof deepSeekResponse.safeParse> = deepSeekResponse.safeParse(body);
	if (!parsed.success) {
		throw new Error("DeepSeek 搜索响应格式无效。");
	}

	return { results: parsed.data.results.slice(0, MAX_RESULTS).map(limitSnippet) };
}

/**
 * 使用当前 OpenAI 模型的 Responses 网页搜索工具请求来源
 * @param config 当前模型已校验的网关和凭据
 * @param query 模型提供的搜索词
 * @param signal 合并后的超时和取消信号
 * @param timeout 用于区分超时的信号
 * @param cancelled 用于区分用户或轮次取消的信号
 * @param requests 附加模型搜索请求的统一发送与记录入口
 * @param recordUsage 汇报搜索请求实际消耗的模型 token
 */
async function searchOpenAI(
	config: IOpenAIConfig, query: string, signal: AbortSignal, timeout: AbortSignal, cancelled: AbortSignal | undefined,
	requests: ModelRequests, recordUsage: ((usage: LanguageModelUsage) => void) | undefined,
): Promise<IWebSearchOutput> {
	const openai: OpenAIProvider = createOpenAI({
		baseURL: config.baseURL, apiKey: config.apiKey, fetch: requests.sender("search"),
	});
	let response: Pick<GenerateTextResult<ToolSet, never>, "text" | "sources" | "usage" | "finishReason">;
	try {
		signal.throwIfAborted();
		response = await generateText({
			model: openai.responses(config.modelName),
			system: "Search the web for the user's query and provide a brief summary with citations to the sources.",
			prompt: query, tools: { web_search: openai.tools.webSearch() }, toolChoice: "required",
			maxRetries: 0, maxOutputTokens: Math.min(config.maxOutputTokens ?? 2_048, 2_048), abortSignal: signal,
			providerOptions: { openai: { store: false,
				...(config.provider === "openai" ? { reasoningEffort: "low" } : {}) } },
		});
	} catch (error) {
		const service: string = config.provider === "openai" ? "OpenAI" : "当前网关";
		throw searchRequestError(service, error, cancelled?.aborted === true, timeout.aborted);
	}

	requests.complete("search", response.finishReason, response.usage);
	recordUsage?.(response.usage);
	if (response.finishReason !== "stop") {
		throw new Error("网页搜索未完整结束。");
	}

	const urls: Set<string> = new Set();
	const results: IWebSearchResult[] = [];
	for (const source of response.sources) {
		if (source.sourceType !== "url" || !httpURL.safeParse(source.url).success || urls.has(source.url)) {
			continue;
		}

		results.push({ title: source.title ?? source.url, url: source.url });
		urls.add(source.url);
		if (results.length === MAX_RESULTS) {
			break;
		}
	}

	// 概述需要可核对的来源，不单独返回搜索模型生成的文字
	const summary: string = Array.from(response.text.trim()).slice(0, MAX_SUMMARY_LENGTH).join("");
	return { results, ...(results.length === 0 || summary === "" ? {} : { summary }) };
}

/**
 * 根据本轮模型和开关创建网页搜索工具
 * @param config 当前模型已校验的网关和凭据
 * @param budget 附加模型请求与主模型共用的轮次预算
 * @param recordUsage 汇报搜索请求实际消耗的模型 token
 */
export function createWebSearchTool(
	config: IOpenAIConfig, budget?: TurnBudget | ModelRequests, recordUsage?: (usage: LanguageModelUsage) => void,
): IWebSearchTool | undefined {
	if (!canSearchWeb(config)) {
		return undefined;
	}

	const requests: ModelRequests = budget instanceof ModelRequests ? budget : new ModelRequests(budget);
	/**
	 * 使用与 Agent 取消信号关联的限时请求搜索网页
	 * @param input 模型提供的搜索词
	 * @param options 当前工具调用的 SDK 上下文
	 */
	function execute(input: IWebSearchInput, options: ToolCallOptions): Promise<IWebSearchOutput> {
		const { query }: IWebSearchInput = inputSchema.parse(input);
		const isOpenAI: boolean = config.provider !== "deepseek";
		const timeout: AbortSignal = AbortSignal.timeout(isOpenAI ? OPENAI_TIMEOUT_MS : DEEPSEEK_TIMEOUT_MS);
		const cancel: AbortSignal | undefined = options.abortSignal;
		const signal: AbortSignal = cancel === undefined ? timeout : AbortSignal.any([cancel, timeout]);
		return isOpenAI ? searchOpenAI(config, query, signal, timeout, cancel, requests, recordUsage)
			: searchDeepSeek(config, query, signal, timeout, cancel, requests);
	}

	return {
		description: "搜索公开网页并返回标题、来源链接及可用的摘要。用户要求联网或问题依赖最新信息时使用。",
		inputSchema,
		execute,
	} satisfies Tool<IWebSearchInput, IWebSearchOutput>;
}
