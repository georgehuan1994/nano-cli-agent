import { getTracer, Laminar } from "@lmnr-ai/lmnr";
import {
	APICallError,
	type LanguageModelUsage,
	type ModelMessage,
	stepCountIs,
	streamText,
	type StreamTextResult,
	type TextStreamPart,
	type ToolSet,
} from "ai";

import type { IOpenAIConfig, ITokenUsageInfo } from "../types.js";
import { createOpenAIModel } from "./config.js";
import { filterCompatibleMessages } from "./system/filterMessages.js";
import { INTERACTIVE_SYSTEM_PROMPT } from "./system/prompt.js";
import { createTools } from "./tools/registry.js";

/** 工具调用及其执行结果或错误 */
export type TToolEvent = Extract<TextStreamPart<ToolSet>, { type: "tool-call" | "tool-result" | "tool-error" }>;

type TPrepareStep = NonNullable<Parameters<typeof streamText<ToolSet>>[0]["prepareStep"]>;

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
 * 搜索执行完毕后将剩余的模型步骤用于回答，包括向用户说明搜索失败
 * @param options SDK 提供的已完成步骤和下一步设置
 */
const prepareSearchAnswer: TPrepareStep = (options): ReturnType<TPrepareStep> => {
	for (const call of options.steps.at(-1)?.toolCalls ?? []) {
		if (call.toolName === "webSearch") {
			return { toolChoice: "none" };
		}
	}

	return undefined;
};

/**
 * 运行 Agent 并返回模型生成的文本及 token 使用情况
 *
 * @param config OpenAI 配置
 * @param messages 模型的输入消息
 * @param onToken 每当模型生成新的文本时的回调
 * @param onToolEvent 每当收到工具调用、结果或错误时的回调
 * @param abortSignal 中止信号，用于取消模型请求
 *
 * @returns 模型生成的文本及 token 使用情况
 * @throws 当模型请求失败或被取消时抛出错误
 */
export async function runAgent(
	config: IOpenAIConfig,
	messages: ModelMessage[],
	{ onToken, onToolEvent, abortSignal }: IRunOptions,
): Promise<IRunResult> {
	try {
		const result: StreamTextResult<ToolSet, never> = streamText({
			model: createOpenAIModel(config),
			system: INTERACTIVE_SYSTEM_PROMPT,
			messages: filterCompatibleMessages(messages),
			// 模型看到的是工具名、描述和参数 schema，只能请求调用工具
			// SDK 校验参数后，在本地调用对应工具的 execute，例如 getCurrentDateTime
			tools: createTools(config.apiKey),
			// stepCountIs(2) 为 stopWhen 创建停止条件：完成两个模型步骤后不再继续
			// 一步指一次模型生成，从首次调用开始计数；工具执行不单独计步，同一步可调用多个工具
			// SDK 将第一步的工具请求与结果交回模型，搜索后的第二步只生成回答
			stopWhen: stepCountIs(2),
			prepareStep: prepareSearchAnswer,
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
			// 这里的 onError 回调用于处理流式请求中的错误
			// 但 CLI 会在读取流后显示经过处理的错误，因此这里可以保持为空
			onError: (): void => {},
		});

		// fullStream 包含本轮所有模型步骤的事件；这里不执行工具、不修改消息，也不重发请求
		for await (const part of result.fullStream) {
			switch (part.type) {
				case "text-delta":
					onToken(part.text);
					break;
				// SDK 通过 toolCallId 关联调用和结果；单次工具错误只转发，不当作整轮请求失败
				case "tool-call":
				case "tool-result":
				case "tool-error":
					onToolEvent?.(part);
					break;
				case "error":
					throw part.error;
				case "abort":
					throw new Error("模型请求已取消。");
				// 参数流和步骤边界不转发给界面，等 tool-call 提供完整参数再展示
				// start-step / finish-step 标记单个模型步骤；start / finish 标记整轮流
				case "text-start":
				case "text-end":
				case "reasoning-start":
				case "reasoning-end":
				case "reasoning-delta":
				case "tool-input-start":
				case "tool-input-end":
				case "tool-input-delta":
				case "source":
				case "file":
				case "start-step":
				case "finish-step":
				case "start":
				case "finish":
				case "raw":
					break;
			}
		}

		// 整轮用量可跨步骤累加，上下文窗口只对照最后一步的用量
		const [text, totalUsage, stepUsage]: [string, LanguageModelUsage, LanguageModelUsage] = await Promise.all([
			result.text,
			result.totalUsage,
			result.usage,
		]);
		if (text.trim() !== "") {
			return { text, usage: { ...totalUsage, contextTokens: stepUsage.totalTokens } };
		}
	} catch (error) {
		if (abortSignal?.aborted === true) {
			throw new Error("模型请求已取消。", { cause: error });
		}

		const statusCode: number | undefined = APICallError.isInstance(error) ? error.statusCode : undefined;
		if (statusCode !== undefined && statusCode > 0) {
			throw new Error(`网关请求失败（HTTP ${String(statusCode)}）。`, { cause: error });
		}

		throw new Error("模型请求失败，请检查网关地址、连接和模型配置。", { cause: error });
	}

	throw new Error("网关返回了空回复。");
}
