import { getTracer, Laminar } from "@lmnr-ai/lmnr";
import {
	APICallError,
	type LanguageModel,
	type LanguageModelUsage,
	type ModelMessage,
	streamText,
	type StreamTextResult,
	type TextStreamPart,
	type ToolSet,
} from "ai";

import type { IOpenAIConfig, ITokenUsageInfo } from "../types.js";
import { createOpenAIModel } from "./config.js";
import { ContextWindow, ContextWindowError } from "./context/contextWindow.js";
import { type HistoryTurn, SessionHistory } from "./context/sessionHistory.js";
import { filterCompatibleMessages } from "./system/filterMessages.js";
import { INTERACTIVE_SYSTEM_PROMPT } from "./system/prompt.js";
import { createTools } from "./tools/registry.js";

/** 工具调用及其执行结果或错误 */
export type TToolEvent = Extract<TextStreamPart<ToolSet>, { type: "tool-call" | "tool-result" | "tool-error" }>;

interface IRunOptions {
	/** 每当模型生成新的文本时的回调 */
	onToken: (text: string) => void;
	/** 工具调用或执行状态更新时的回调 */
	onToolEvent?: (event: TToolEvent) => void;
	/** 中止信号，用于取消模型请求 */
	abortSignal?: AbortSignal;
}

export interface IRunResult {
	/** 模型生成的文本 */
	text: string;
	/** token 用量 */
	usage: ITokenUsageInfo;
}

/**
 * 累加网关报告的 token 用量，未上报的字段维持原值
 * @param previous 已完成请求的统计
 * @param current 本次请求的统计
 */
function addTokens(previous: number | undefined, current: number | undefined): number | undefined {
	return current === undefined ? previous : (previous ?? 0) + current;
}

type TTurnArguments = [messages: ModelMessage[], options: IRunOptions]
	| [session: SessionHistory, prompt: string, options: IRunOptions];

/** 流错误由消费 fullStream 的调用方处理 */
function handleStreamError(): void {}

/**
 * 在会话中运行一个用户轮次，或使用调用方提供的消息运行独立轮次
 * @param config OpenAI 配置
 * @param args 会话与本轮输入或独立消息数组，以及流式回调与取消信号
 * @returns 最终答复及本轮用量
 */
export async function runAgent(
	config: IOpenAIConfig,
	...args: TTurnArguments
): Promise<IRunResult> {
	const turn: HistoryTurn = args.length === 3
		? args[0].begin(args[1])
		: new SessionHistory().begin(filterCompatibleMessages(args[0]));
	const options: IRunOptions = args.length === 3 ? args[2] : args[1];
	const { abortSignal }: IRunOptions = options;
	const usage: ITokenUsageInfo = {
		inputTokens: undefined, outputTokens: undefined, totalTokens: undefined, contextTokens: undefined,
	};

	/**
	 * 将一次生成或摘要请求计入本轮用量
	 * @param stepUsage 网关返回的一次请求用量
	 */
	function recordUsage(stepUsage: LanguageModelUsage): void {
		usage.inputTokens = addTokens(usage.inputTokens, stepUsage.inputTokens);
		usage.outputTokens = addTokens(usage.outputTokens, stepUsage.outputTokens);
		usage.totalTokens = addTokens(usage.totalTokens, stepUsage.totalTokens);
	}

	try {
		const model: LanguageModel = createOpenAIModel(config);
		let readLimit: number;
		/** 在实际读取历史时使用最近一次预算检查给出的分页上限 */
		function pageLimit(): number {
			return readLimit;
		}

		const tools: ToolSet = createTools(config.apiKey, turn, pageLimit);
		const context: ContextWindow = new ContextWindow(config, tools, model, turn, abortSignal, recordUsage);
		for (;;) {
			abortSignal?.throwIfAborted();
			const messages: ModelMessage[] = await context.prepare();
			readLimit = context.pageLimit;
			const result: StreamTextResult<ToolSet, never> = streamText({
				model,
				system: INTERACTIVE_SYSTEM_PROMPT,
				messages,
				tools,
				...(Laminar.initialized()
					? {
							experimental_telemetry: {
								isEnabled: true,
								functionId: "nano-cli-agent",
								recordInputs: true,
								recordOutputs: true,
								tracer: getTracer(),
							},
						}
					: {}),
				...(abortSignal === undefined ? {} : { abortSignal }),
				onError: handleStreamError,
			});

			for await (const part of result.fullStream) {
				if (part.type === "text-delta") {
					options.onToken(part.text);
				} else if (part.type === "tool-call" || part.type === "tool-result" || part.type === "tool-error") {
					options.onToolEvent?.(part);
				} else if (part.type === "error") {
					throw part.error;
				} else if (part.type === "abort") {
					throw new Error("模型请求已取消。");
				}
			}

			const { messages: generated }: Awaited<typeof result.response> = await result.response;
			const stepUsage: LanguageModelUsage = await result.usage;
			recordUsage(stepUsage);
			abortSignal?.throwIfAborted();
			turn.stage(generated);
			// 单次 streamText 生成一个步骤，SDK 执行的本地工具已将配对结果追加在消息末尾
			if (generated.at(-1)?.role === "tool") {
				continue;
			}

			const text: string = await result.text;
			if (text.trim() === "") {
				break;
			}

			abortSignal?.throwIfAborted();
			turn.commit(context.checkpoint);
			return { text, usage: { ...usage, contextTokens: stepUsage.totalTokens } };
		}
	} catch (error) {
		if (abortSignal?.aborted === true) {
			throw new Error("模型请求已取消。", { cause: error });
		}

		if (error instanceof ContextWindowError) {
			throw error;
		}

		const statusCode: number | undefined = APICallError.isInstance(error) ? error.statusCode : undefined;
		if (statusCode !== undefined && statusCode > 0) {
			throw new Error(`网关请求失败（HTTP ${String(statusCode)}）。`, { cause: error });
		}

		throw new Error("模型请求失败，请检查网关地址、连接和模型配置。", { cause: error });
	}

	throw new Error("网关返回了空回复。");
}
