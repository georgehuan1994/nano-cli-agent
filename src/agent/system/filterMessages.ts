import type { AssistantContent, ModelMessage } from "ai";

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
