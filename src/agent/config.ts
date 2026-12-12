import { createDeepSeek, type DeepSeekChatOptions } from "@ai-sdk/deepseek";
import { createOpenAI, type OpenAIProvider } from "@ai-sdk/openai";
import {
	APICallError, defaultSettingsMiddleware, EmptyResponseBodyError, InvalidResponseDataError, JSONParseError,
	type LanguageModel, type LanguageModelMiddleware, RetryError, TypeValidationError, wrapLanguageModel,
} from "ai";

import type { IOpenAIConfig, TModelApiType, TReasoningEffort } from "../types.js";
import { normalizeCompatibleDeepSeekStream } from "./deepSeekStream.js";

const DEEP_SEEK_EFFORTS: Readonly<
	Record<Exclude<TReasoningEffort, "none">, NonNullable<DeepSeekChatOptions["reasoningEffort"]>>
> = { minimal: "low", low: "low", medium: "high", high: "high", xhigh: "high", max: "max" };

/**
 * 核验网关地址并去掉已包含的 API 路径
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

	const path: string = endpoint.pathname.replace(/\/+$/, "").replace(/\/(?:chat\/completions|responses)$/, "");
	return `${endpoint.origin}${path}`;
}

/**
 * 获取模型实际使用的 API 协议
 * @param config 已校验的网关和模型配置
 */
export function modelApiType(config: IOpenAIConfig): TModelApiType {
	return config.apiType ?? (config.provider === "openai" ? "responses" : "chat-completions");
}

/**
 * 判断模型是否使用支持 reasoning_content 往返的 DeepSeek Chat 适配器
 * @param config 已校验的网关和模型配置
 */
export function usesDeepSeekChat(config: IOpenAIConfig): boolean {
	return modelApiType(config) === "chat-completions"
		&& (config.provider === "deepseek" || config.deepseekChat === true);
}

/**
 * 兼容 DeepSeek 网关的推理档位和工具分片格式
 * @param effort 兼容网关所声明并已选中的推理档位，省略时使用网关默认值
 * @param transport 完成兼容转换后实际发出请求的入口
 */
function compatibleDeepSeekFetch(effort: TReasoningEffort | undefined, transport: typeof fetch): typeof fetch {
	/**
	 * 在 SDK 完成 Chat 请求序列化后保留配置中的 reasoning_effort
	 * @param input SDK 生成的 Chat Completions 请求地址
	 * @param init SDK 生成的请求选项和 JSON 正文
	 */
	async function send(input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> {
		const request: Request = new Request(input, { ...init, redirect: "error" });
		if (effort === undefined) {
			return normalizeCompatibleDeepSeekStream(await transport(request));
		}

		const body: unknown = await request.json();
		if (typeof body !== "object" || !body || Array.isArray(body)) {
			throw new Error("Chat Completions 请求格式无效。");
		}

		const response: Response = await transport(new Request(request, {
			body: JSON.stringify({ ...body, reasoning_effort: effort }),
		}));
		return normalizeCompatibleDeepSeekStream(response);
	}

	return send;
}

/**
 * 将通用推理档位转换为 DeepSeek 的思考开关和官方档位
 * @param effort 当前模型选中的推理档位，省略时由网关决定
 */
function deepSeekOptions(effort: TReasoningEffort | undefined): DeepSeekChatOptions {
	if (effort === undefined) {
		return {};
	}

	if (effort === "none") {
		return { thinking: { type: "disabled" } };
	}

	return { thinking: { type: "enabled" }, reasoningEffort: DEEP_SEEK_EFFORTS[effort] };
}

type TGenerateInvocation = Parameters<NonNullable<LanguageModelMiddleware["wrapGenerate"]>>[0];
type TStreamInvocation = Parameters<NonNullable<LanguageModelMiddleware["wrapStream"]>>[0];
type TGenerateResponse = Awaited<ReturnType<TGenerateInvocation["doGenerate"]>>;
type TStreamResponse = Awaited<ReturnType<TStreamInvocation["doStream"]>>;
type TStreamPart = TStreamResponse["stream"] extends ReadableStream<infer TPart> ? TPart : never;

/** 标识已脱敏的网关故障，作为轮次结果传递给交互界面 */
class SafeGatewayError extends Error {}

/**
 * 查找可安全显示的网关故障，重试耗尽时只保留最后一次失败的诊断
 * @param error SDK 的请求失败、响应解析错误或其他异常
 */
export function gatewayFailureMessage(error: unknown): string | undefined {
	const failure: unknown = RetryError.isInstance(error) ? error.lastError : error;
	if (failure instanceof SafeGatewayError) {
		return failure.message;
	}

	if (APICallError.isInstance(failure)) {
		const statusCode: number | undefined = failure.statusCode;
		return statusCode === undefined || statusCode <= 0 ? "网关请求失败。"
			: `网关请求失败（HTTP ${String(statusCode)}）。`;
	}

	if (JSONParseError.isInstance(failure) || TypeValidationError.isInstance(failure)
		|| InvalidResponseDataError.isInstance(failure)) {
		return "网关响应格式无效。";
	}

	return EmptyResponseBodyError.isInstance(failure) ? "网关返回了空回复。" : undefined;
}

/**
 * 保留网关错误的状态和重试属性，避免原文进入评估报告、会话日志或 trace
 * @param error SDK 或网关返回的异常
 * @param signal 调用方用于区分主动取消的信号
 */
function safeGatewayError(error: unknown, signal: AbortSignal | undefined): Error {
	if (signal?.aborted === true || (error instanceof Error && error.name === "AbortError")) {
		return new DOMException("模型请求已取消。", "AbortError");
	}

	if (APICallError.isInstance(error)) {
		const statusCode: number | undefined = error.statusCode;
		return new APICallError({
			message: statusCode === undefined ? "网关请求失败。" : `网关请求失败（HTTP ${String(statusCode)}）。`,
			url: "", requestBodyValues: undefined, isRetryable: error.isRetryable,
			...(statusCode === undefined ? {} : { statusCode }),
		});
	}

	return new SafeGatewayError(gatewayFailureMessage(error) ?? "网关请求失败，请检查连接和模型配置。");
}

/**
 * 在评估和摘要使用的非流式请求上清理网关错误
 * @param invocation SDK 提供的原始生成调用及其取消信号
 */
async function safeGenerate({ doGenerate, params }: TGenerateInvocation): Promise<TGenerateResponse> {
	try {
		return await doGenerate();
	} catch (error) {
		throw safeGatewayError(error, params.abortSignal);
	}
}

/**
 * 保证交互和流式评估收到的网关异常不包含服务端原文
 * @param invocation SDK 提供的流式模型调用及其取消信号
 */
async function safeStream({ doStream, params }: TStreamInvocation): Promise<TStreamResponse> {
	let response: TStreamResponse;
	try {
		response = await doStream();
	} catch (error) {
		throw safeGatewayError(error, params.abortSignal);
	}

	/**
	 * 清理服务端在响应流中发送的错误事件
	 * @param part 当前 SDK 流事件
	 * @param controller 交付已清理事件的流控制器
	 */
	function redactPart(part: TStreamPart, controller: TransformStreamDefaultController<TStreamPart>): void {
		controller.enqueue(part.type === "error" ? { ...part, error: safeGatewayError(part.error, params.abortSignal) }
			: part);
	}

	return { ...response, stream: response.stream.pipeThrough(new TransformStream({ transform: redactPart })) };
}

const safeModelErrors: LanguageModelMiddleware = { wrapGenerate: safeGenerate, wrapStream: safeStream };

/**
 * 创建供交互、评估和上下文压缩复用的模型
 * @param config 已校验的网关和模型配置
 * @param transport 交互轮次可按用途提供带预算的发送入口
 */
export function createOpenAIModel(config: IOpenAIConfig, transport: typeof fetch = fetch): LanguageModel {
	const { baseURL, apiKey, modelName, reasoningEffort, provider, maxOutputTokens }: IOpenAIConfig = config;
	const apiType: TModelApiType = modelApiType(config);
	const settings: Parameters<typeof defaultSettingsMiddleware>[0]["settings"] = {
		...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
	};
	let model: Parameters<typeof wrapLanguageModel>[0]["model"];
	if (usesDeepSeekChat(config)) {
		// 兼容网关只需 DeepSeek 消息结构，推理控制沿用自身公开的 Chat Completions 档位
		const fetcher: typeof fetch = provider === "deepseek"
			? transport : compatibleDeepSeekFetch(reasoningEffort, transport);
		model = createDeepSeek({ baseURL, apiKey, fetch: fetcher })(modelName);
		if (provider === "deepseek") {
			settings.providerOptions = { deepseek: deepSeekOptions(reasoningEffort) };
		}
	} else {
		const openai: OpenAIProvider = createOpenAI({ baseURL, apiKey, fetch: transport });
		model = apiType === "responses" ? openai.responses(modelName) : openai.chat(modelName);
		settings.providerOptions = { openai: {
			...(reasoningEffort === undefined ? {} : { reasoningEffort }),
			// Responses 依靠本地历史续接，避免依赖服务端保存的响应状态
			...(apiType === "responses" ? { store: false } : {}),
		} };
	}

	const middleware: LanguageModelMiddleware = defaultSettingsMiddleware({ settings });
	return wrapLanguageModel({ model, middleware: [safeModelErrors, middleware] });
}
