import { stripVTControlCharacters } from "node:util";

/**
 * 将标识符排成 Markdown 行内代码，支持值本身包含反引号
 * @param text 需要原样显示的标识符
 */
export function codeSpan(text: string): string {
	const value: string = stripVTControlCharacters(text).replace(/[\r\n]+/gu, " ");
	let width: number = 1;
	for (const run of value.matchAll(/`+/gu)) {
		width = Math.max(width, run[0].length + 1);
	}

	const fence: string = "`".repeat(width);
	const pad: string = value.startsWith("`") || value.endsWith("`") ? " " : "";
	return `${fence}${pad}${value}${pad}${fence}`;
}

/**
 * 将完整正文放入引用块，保留 Markdown 的标题、表格、空行和代码缩进
 * @param text 原始正文
 * @param fallback 没有可见正文时使用的说明
 */
export function markdownText(text: string, fallback: string): string {
	const clean: string = stripVTControlCharacters(text).replace(/\r\n?/gu, "\n");
	const body: string = clean.trim() === "" ? fallback : clean;
	return body.replace(/^/gmu, "> ");
}
