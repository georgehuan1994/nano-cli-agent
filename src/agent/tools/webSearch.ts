import type { Tool, ToolCallOptions } from "ai";
import { z } from "zod";

interface IWebSearchInput {
	/** 描述本次检索目标的关键词或问题 */
	query: string;
}

interface IWebSearchResult {
	/** 来源网页的标题 */
	title: string;
	/** 可供用户查看的 HTTP(S) 来源链接 */
	url: string;
	/** 与搜索词相关的网页摘要 */
	snippet: string;
}

interface IWebSearchOutput {
	/** 按搜索服务的相关性顺序排列的结果，零命中时为空数组 */
	results: IWebSearchResult[];
}

interface IWebSearchTool {
	/** 告知模型何时发起搜索 */
	description: string;
	/** SDK 用于校验模型生成的搜索参数 */
	inputSchema: z.ZodType<IWebSearchInput>;
	/**
	 * 请求 DeepSeek 并返回可引用的来源
	 * @param input 本次搜索的参数
	 * @param options SDK 提供的调用上下文
	 */
	execute(input: IWebSearchInput, options: ToolCallOptions): Promise<IWebSearchOutput>;
}

const MAX_RESULTS: number = 5;
const MAX_SNIPPET_LENGTH: number = 300;
const SEARCH_TIMEOUT_MS: number = 10_000;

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

const responseSchema: z.ZodType<IWebSearchOutput> = z.object({
	results: z.array(z.object({
		title: z.string(),
		url: z.url({ protocol: /^https?$/u }),
		snippet: z.string(),
	})),
});

/**
 * 限制发送给模型和终端的摘要长度，保留完整的 Unicode 码点
 * @param result 已校验并去除服务商扩展字段的搜索结果
 */
function limitSnippet(result: IWebSearchResult): IWebSearchResult {
	return { ...result, snippet: Array.from(result.snippet).slice(0, MAX_SNIPPET_LENGTH).join("") };
}

/**
 * 将服务端状态码转换为工具错误，避免向模型暴露响应正文
 * @param status 搜索服务返回的 HTTP 状态码
 */
function httpError(status: number): Error {
	if (status === 401) {
		return new Error("DeepSeek 搜索鉴权失败（HTTP 401），请检查 OPENAI_API_KEY 是否可用于 DeepSeek。");
	}

	if (status === 429) {
		return new Error("DeepSeek 搜索已达限流阈值（HTTP 429），请稍后重试。");
	}

	return new Error(`DeepSeek 搜索失败（HTTP ${String(status)}）。`);
}

/**
 * 生成可展示的请求错误，避免网络异常的详情泄露凭据或响应正文
 * @param error 网络请求或 JSON 解析抛出的异常
 * @param cancelled 当前 Agent 请求是否已取消
 * @param timedOut 搜索是否已超过时限
 */
function searchRequestError(error: unknown, cancelled: boolean, timedOut: boolean): Error {
	if (cancelled) {
		return new Error("网页搜索已取消。");
	}

	if (timedOut) {
		return new Error("DeepSeek 搜索超时，请稍后重试。");
	}

	if (error instanceof SyntaxError) {
		return new Error("DeepSeek 搜索响应格式无效。");
	}

	return new Error("DeepSeek 搜索网络请求失败，请检查网络连接。");
}

/**
 * 创建使用指定 DeepSeek 凭据的网页搜索工具
 * @param apiKey 用于鉴权的 DeepSeek 搜索 API Key
 */
export function createWebSearchTool(apiKey: string): IWebSearchTool {
	/**
	 * 使用与 Agent 取消信号关联的限时请求搜索网页
	 * @param input 模型提供的搜索词
	 * @param options 当前工具调用的 SDK 上下文
	 */
	async function execute(input: IWebSearchInput, options: ToolCallOptions): Promise<IWebSearchOutput> {
		const { query }: IWebSearchInput = inputSchema.parse(input);
		const timeout: AbortSignal = AbortSignal.timeout(SEARCH_TIMEOUT_MS);
		const signal: AbortSignal = options.abortSignal ? AbortSignal.any([options.abortSignal, timeout]) : timeout;
		let response: Response;
		let body: unknown;
		try {
			signal.throwIfAborted();
			response = await fetch("https://api.deepseek.com/v1/tools/search", {
				method: "POST",
				headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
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
			throw searchRequestError(error, options.abortSignal?.aborted === true, timeout.aborted);
		}

		if (!response.ok) {
			throw httpError(response.status);
		}

		const parsed: z.ZodSafeParseResult<IWebSearchOutput> = responseSchema.safeParse(body);
		if (!parsed.success) {
			throw new Error("DeepSeek 搜索响应格式无效。");
		}

		return { results: parsed.data.results.slice(0, MAX_RESULTS).map(limitSnippet) };
	}

	return {
		description: "搜索公开网页并返回标题、来源链接和摘要。用户要求联网或问题依赖最新信息时使用。",
		inputSchema,
		execute,
	} satisfies Tool<IWebSearchInput, IWebSearchOutput>;
}
