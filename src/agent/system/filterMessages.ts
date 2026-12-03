import type { ModelMessage } from "ai";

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
