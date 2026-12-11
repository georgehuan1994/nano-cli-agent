import type { AssistantContent, ModelMessage } from "ai";

import type { IOpenAIConfig } from "../../types.js";
import { usesDeepSeekChat } from "../config.js";

/**
 * 识别需要回传明文推理的 DeepSeek 网关和模型
 * @param config 本轮已校验的选中模型
 */
export function deepSeekReasoningOrigin(config: IOpenAIConfig): string | undefined {
	return usesDeepSeekChat(config) ? JSON.stringify([config.baseURL, config.modelName]) : undefined;
}

/**
 * 标记生成推理的网关和模型，供同模型的后续请求复用
 * @param messages 本次生成返回的 SDK 消息
 * @param origin 本轮的 DeepSeek 网关和模型标识，其他提供方省略
 */
export function tagDeepSeekReasoning(messages: ModelMessage[], origin: string | undefined): ModelMessage[] {
	if (origin === undefined) {
		return messages;
	}

	const reasoningOrigin: string = origin;
	/**
	 * 仅在含推理的助手消息上保存本地标识
	 * @param message SDK 返回的单条消息
	 */
	function tagAssistant(message: ModelMessage): ModelMessage {
		if (message.role === "assistant" && typeof message.content !== "string") {
			for (const part of message.content) {
				if (part.type === "reasoning") {
					return {
						...message,
						providerOptions: { ...message.providerOptions, nca: { deepSeekReasoningOrigin: reasoningOrigin } },
					};
				}
			}
		}

		return message;
	}

	return messages.map(tagAssistant);
}

/**
 * 去除 SDK 保留的网关选项，同时继续使用正常的对话内容
 * @param source 消息或消息分段，可能带有网关专用字段
 */
function withoutProviderOptions<TValue extends { providerOptions?: unknown }>(source: TValue): TValue {
	if (!Object.hasOwn(source, "providerOptions")) {
		return source;
	}

	const copy: TValue = { ...source };
	delete copy.providerOptions;
	return copy;
}

/**
 * 将旧轮次整理成可以交给另一个 Chat Completions 网关的结构
 * @param message 档案里的原始模型消息，保持原值供历史回查
 */
export function portableModelMessage(message: ModelMessage): ModelMessage {
	if (message.role === "system" || typeof message.content === "string") {
		return withoutProviderOptions(message);
	}

	if (message.role === "assistant") {
		const content: Exclude<AssistantContent, string> = [];
		for (const part of message.content) {
			if (part.type !== "reasoning") {
				content.push(withoutProviderOptions(part));
			}
		}

		return { ...withoutProviderOptions(message), content };
	}

	if (message.role === "user") {
		return { ...withoutProviderOptions(message), content: message.content.map(withoutProviderOptions) };
	}

	return { ...withoutProviderOptions(message), content: message.content.map(withoutProviderOptions) };
}

/**
 * 判断历史消息是否需要保留
 * @param message 待检查的历史消息
 * @returns 是否保留这条消息
 */
function isCompatibleMessage(message: ModelMessage): boolean {
	if (message.role !== "assistant") {
		return true;
	}

	if (typeof message.content === "string") {
		return message.content.trim() !== "";
	}

	for (const part of message.content) {
		// 保留工具调用消息，避免后续的 tool 结果失去对应调用
		if (part.type === "tool-call" || (part.type === "text" && part.text.trim() !== "")) {
			return true;
		}
	}

	return false;
}

/**
 * 过滤对话历史中没有正文或工具调用的助手消息
 * @param messages 原始对话历史
 * @returns 按原顺序保留的历史消息
 */
export function filterCompatibleMessages(messages: readonly ModelMessage[]): ModelMessage[] {
	return messages.filter(isCompatibleMessage);
}
