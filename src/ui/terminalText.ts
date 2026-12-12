import { stripVTControlCharacters } from "node:util";

/**
 * 在过滤控制字符时保留可用于普通文本排版的字符
 * @param character 命中的控制字符
 */
function keepTextLayout(character: string): string {
	return character === "\n" || character === "\t" ? character : "";
}

/**
 * 将不受信任的输出作为文本呈现，保留普通换行和制表符
 * @param value 模型、工具或路径提供的原文
 */
export function safeTerminalText(value: string): string {
	return stripVTControlCharacters(value).replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, keepTextLayout);
}
