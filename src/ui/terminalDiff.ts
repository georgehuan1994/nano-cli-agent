import { fg, measureEditText, type RenderContext, StyledText, type TextChunk } from "@opentui/core";

import type { IPatchEvidence } from "../agent/execution/patchEvidence.js";
import type { IWorktreeDiffLine } from "../agent/sessions/worktreeReview.js";
import { safeTerminalText } from "./terminalText.js";
import type { ICodeTheme, ITerminalTheme } from "./terminalTheme.js";

type TLine = IPatchEvidence["lines"][number] | IWorktreeDiffLine;
const graphemes: Intl.Segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const supported: Set<string> = new Set((
	"js cjs mjs jsx ts cts mts tsx typescript javascript python py rust rs go java c cpp h cs json jsonc " +
	"sh bash ps1 powershell rb yaml yml toml"
).split(" "));
const keywords: Set<string> = new Set((
	"abstract as async await break case catch class const continue def default else enum export extends false " +
	"finally fn for from func function if implements import in interface let match mod mut new null of package " +
	"private public pub readonly return static struct switch this throw true try type undefined use var while yield"
).split(" "));
const literals: string = /"(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?|`(?:\\.|[^`\\])*`?/u.source;
const words: string = /[\p{L}$_][\p{L}\p{M}\p{N}$_]*|\d+(?:\.\d+)?|[=<>!+*/%&|?:-]+/u.source;
const slashTokens: RegExp = new RegExp(`//.*|/\\*.*|${literals}|${words}`, "gu");
const hashTokens: RegExp = new RegExp(`#.*|${literals}|${words}`, "gu");

/**
 * 为单行代码提供有界的词法着色，超出预算或语言未知时保留全部原文
 * @param text 已清理的代码，不包含 diff 的增删符号
 * @param language 文件路径、扩展名或 Markdown 围栏语言
 * @param colors 基于该行底色派生的语义前景
 */
export function highlightCode(text: string, language: string, colors: ICodeTheme): TextChunk[] {
	const extension: string = language.slice(language.lastIndexOf(".") + 1).toLowerCase();
	if (text.length > 2048 || !supported.has(extension)) {
		return [fg(colors.text)(text)];
	}

	const chunks: TextChunk[] = [];
	const hashComment: boolean = /^(?:python|py|sh|bash|ps1|powershell|rb|yaml|yml|toml)$/u.test(extension);
	let start: number = 0;
	for (const match of text.matchAll(hashComment ? hashTokens : slashTokens)) {
		if (chunks.length > 160) {
			return [fg(colors.text)(text)];
		}

		const word: string = match[0];
		const end: number = match.index + word.length;
		const comment: boolean = hashComment ? word.startsWith("#") : word.startsWith("//") || word.startsWith("/*");
		const color: ICodeTheme["text"] = comment ? colors.comment
			: /^["'`]/u.test(word) ? colors.string : /^\d/u.test(word) ? colors.number
				: keywords.has(word) ? colors.keyword : /^[A-Z]/u.test(word) ? colors.type
					: /^[\p{L}$_]/u.test(word) ? text[end] === "(" ? colors.method : colors.text : colors.operator;
		if (color === colors.text) {
			continue;
		}

		if (start < match.index) {
			chunks.push(fg(colors.text)(text.slice(start, match.index)));
		}

		chunks.push(fg(color)(word));
		start = end;
	}

	if (start < text.length) {
		chunks.push(fg(colors.text)(text.slice(start)));
	}

	return chunks;
}

/**
 * 取同一文件或 Git 分段需要预留的单侧行号列数
 * @param lines 该段原始证据行
 */
export function diffDigits(lines: readonly TLine[]): number {
	let max: number = 0;
	for (const line of lines) {
		max = Math.max(max, line.oldLine ?? 0, line.newLine ?? 0);
	}

	return String(max).length;
}

/**
 * 整行着色后按字素划分显示行，续行保留行号和符号的缩进
 * @param line 一行已落盘的补丁证据或 Git 工作树差异
 * @param digits 单侧行号列宽
 * @param path 文件名，决定前景语法
 * @param columns 可用宽度，不包含工作树的定位与批注标记
 * @param widthMethod 当前终端使用的列宽计算方式
 * @param theme 终端语义色板
 * @param limit 预览所需的行数，包含判断溢出所需的额外一行
 */
export function diffRows(
	line: TLine, digits: number, path: string, columns: number,
	widthMethod: RenderContext["widthMethod"], theme: ITerminalTheme, limit: number = Infinity,
): TextChunk[][] {
	const colors: ICodeTheme = line.kind === "addition" ? theme.diff.add
		: line.kind === "deletion" ? theme.diff.delete : theme.diff.context;
	const header: boolean = line.kind === "header" || line.kind === "hunk";
	const text: string = safeTerminalText(line.text).replace(/\t/gu, "    ").replace(/\n/gu, " ");
	const prefix: string = header ? ""
		: `${String(line.oldLine ?? "").padStart(digits)} ${String(line.newLine ?? "").padStart(digits)} │ `;
	// 极端截断时证据可能只剩省略号，仍按实际行类型标明方向并保留原文
	const sign: string = header ? "" : line.kind === "addition" ? "+" : line.kind === "deletion" ? "-" : " ";
	const content: string = text.startsWith(sign) ? text.slice(sign.length) : text;
	const available: number = Math.max(2, columns - prefix.length - sign.length);
	const chunks: TextChunk[] = header ? [fg(colors.lineNumber)(content)] : highlightCode(content, path, colors);
	const rows: TextChunk[][] = [];
	let index: number = 0;
	let offset: number = 0;
	/**
	 * 顺序消费已着色的文本片段，不让折行打断字符串或注释的颜色
	 * @param length 本行代码占用的 UTF-16 单元数
	 * @param width 实际显示列数
	 */
	function append(length: number, width: number): void {
		const row: TextChunk[] = [];
		if (!header) {
			row.push(fg(colors.lineNumber)(rows.length === 0 ? prefix : " ".repeat(prefix.length)));
			row.push(fg(colors.sign)(rows.length === 0 ? sign : " "));
		}

		let remaining: number = length;
		while (remaining > 0) {
			const token: TextChunk | undefined = chunks[index];
			if (token === undefined) {
				break;
			}

			const part: string = token.text.slice(offset, offset + remaining);
			row.push({ ...token, text: part });
			remaining -= part.length;
			offset += part.length;
			if (offset === token.text.length) {
				index++;
				offset = 0;
			}
		}

		if (line.kind === "addition" || line.kind === "deletion") {
			// 空白新增行也要有整行色带，但填充不进入原始证据和批注
			if (width < available) {
				row.push(fg(colors.text)(" ".repeat(available - width)));
			}

			for (const chunk of row) {
				chunk.bg = colors.background;
			}
		}

		rows.push(row);
	}

	const measured: number = measureEditText(content, { widthMethod });
	if (measured <= available) {
		append(content.length, measured);
		return rows;
	}

	// 压缩后的脚本常在单行内包含大量 ASCII，按列切片即可，避免逐字调用原生测量
	if (/^[ -~]+$/u.test(content)) {
		for (let start: number = 0; start < content.length && rows.length < limit; start += available) {
			const count: number = Math.min(available, content.length - start);
			append(count, count);
		}

		return rows;
	}

	let length: number = 0;
	let width: number = 0;
	for (const { segment } of graphemes.segment(content)) {
		const size: number = measureEditText(segment, { widthMethod });
		if (length > 0 && width + size > available) {
			append(length, width);
			if (rows.length >= limit) {
				return rows;
			}

			length = 0;
			width = 0;
		}

		length += segment.length;
		width += size;
	}

	append(length, width);
	return rows;
}

/**
 * 工作树只用前两列标出当前位置与批注，选中状态不覆盖增删底或语法前景
 * @param chunks 按可用宽度排版的同一显示行
 * @param selected 键盘当前定位的行
 * @param marked 当前原始行是否含有用户批注
 * @param theme 当前终端语义色
 */
export function worktreeLine(
	chunks: readonly TextChunk[], selected: boolean, marked: boolean, theme: ITerminalTheme,
): StyledText {
	const marker: TextChunk = selected ? {
		__isChunk: true, text: "›", fg: theme.selectionText, bg: theme.selection,
		attributes: theme.selectionAttributes,
	} : fg(theme.muted)(" ");
	return new StyledText([marker, fg(theme.accent)(marked ? "•" : " "), ...chunks]);
}
