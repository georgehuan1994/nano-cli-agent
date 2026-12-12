import {
	BoxRenderable, type MarkdownBlock, type MarkdownInlineSpan, type MarkdownOptions, measureEditText, type Renderable,
	type RenderContext, type RenderNodeContext, StyledText, SyntaxStyle, TextAttributes, type TextChunk,
	TextRenderable, type TextTableContent, TextTableRenderable, type WidthMethod,
} from "@opentui/core";

import { highlightCode } from "./terminalDiff.js";
import { safeTerminalText } from "./terminalText.js";
import type { ICodeTheme, ITerminalTheme } from "./terminalTheme.js";

/**
 * 为同一终端的流式回答和定稿共用一份语义样式
 * @param context 当前终端的原生绘制上下文
 * @param theme 已校色的终端主题
 */
export function terminalMarkdownStyle(context: RenderContext, theme: ITerminalTheme): SyntaxStyle {
	// OpenTUI 单独读取表头的 markup.heading，实际段落标题按级别匹配
	return SyntaxStyle.fromStyles({
		default: { fg: theme.text },
		conceal: { fg: theme.muted },
		"markup.heading": { fg: theme.heading, bold: true },
		"markup.heading.1": { fg: theme.heading, bold: true, underline: true },
		"markup.heading.2": { fg: theme.heading, bold: true },
		"markup.heading.3": { fg: theme.heading, bold: true, italic: true },
		"markup.heading.4": { fg: theme.heading, italic: true },
		"markup.heading.5": { fg: theme.heading, italic: true },
		"markup.heading.6": { fg: theme.heading, italic: true },
		"markup.strong": { fg: theme.strong, bold: true },
		"markup.italic": { italic: true },
		"markup.list": { fg: theme.bullet, bold: true },
		"markup.raw": { fg: theme.code, bold: theme.code.equals(theme.text) },
		"markup.link": { fg: theme.link, underline: true },
		"markup.quote": { fg: theme.muted, italic: true },
		"markup.strikethrough": { strikethrough: true },
	}, context.nativeScene);
}

/** 给原生标题补上可定位等级的前缀，斜体和颜色不可用时也能辨认 */
class Heading extends BoxRenderable {
	private readonly prefix: TextRenderable;

	/**
	 * 让长标题的续行与文字对齐，前缀不进入选区
	 * @param body 原生渲染器保留的标题文字与链接
	 * @param theme 当前语义主题
	 */
	public constructor(body: TextRenderable, theme: ITerminalTheme) {
		super(body.ctx, { width: "100%", maxWidth: 96, flexDirection: "row", flexShrink: 0 });
		this.prefix = new TextRenderable(body.ctx, {
			fg: theme.heading, attributes: TextAttributes.BOLD, flexShrink: 0, selectable: false,
		});
		this.add(this.prefix);
		body.flexShrink = 1;
		this.add(body);
	}

	/**
	 * 更新流式输入过程中尚未稳定的标题等级
	 * @param level Markdown 标题级别
	 */
	public setLevel(level: number): void {
		this.prefix.content = "#".repeat(level) + " ";
	}
}

/**
 * 围栏代码与差异共用有界的本地着色器，超大块保留全部原文
 * @param block Markdown 代码块
 * @param colors 当前底色下的语法前景
 */
function codeContent(block: MarkdownBlock, colors: ICodeTheme): string | StyledText {
	const text: string = block.text;
	const language: string = block.lang ?? "";
	if (language === "" || text.length > 64 * 1024) {
		return text;
	}

	const chunks: TextChunk[] = [];
	for (const [index, line] of text.split("\n").entries()) {
		if (index > 0) {
			chunks.push({ __isChunk: true, text: "\n" });
		}

		chunks.push(...highlightCode(line, language, colors));
		if (chunks.length > 4096) {
			return text;
		}
	}

	return new StyledText(chunks);
}

/**
 * 识别需要露出定位信息的本地路径，区分 Windows 盘符、文件行号与外部 URL
 * @param target Markdown 解析器保存的原始链接目标
 */
function isLocalPath(target: string): boolean {
	if (/^(?:file:|[a-z]:[\\/])/iu.test(target)) {
		return true;
	}

	const path: string = target.replace(/(?::\d+){1,2}$/u, "");
	return !/^(?:[a-z][a-z\d+.-]*:|#|\/\/)/iu.test(path);
}

/**
 * 计算各列保持可扫读所需的最低宽度，短状态列保留原宽，长字段留出换行空间
 * @param rows 原生 Markdown 解析后的表头和数据
 * @param method 终端对宽字符和组合字素的计量方式
 */
function minimumTableWidth(rows: TextTableContent, method: WidthMethod): number {
	const sizes: number[] = [];
	for (const row of rows) {
		for (const [index, cell] of row.entries()) {
			let value: string = "";
			for (const chunk of cell ?? []) {
				value += chunk.text;
			}

			const columns: number = measureEditText(value, { widthMethod: method });
			// 长说明至少分到 24 列，估计需要四行以上时即使在普通窗也改用逐项布局
			sizes[index] = Math.max(sizes[index] ?? 0, Math.min(24, columns), Math.ceil(columns / 3));
		}
	}

	let width: number = Math.max(0, sizes.length - 1) * 2;
	for (const columns of sizes) {
		width += columns;
	}

	return width;
}

/**
 * 每条记录按原顺序展开，沿用表头、链接和代码片段，复制时不夹带绘制边线
 * @param rows 表头与数据行
 */
function tableRecords(rows: TextTableContent): StyledText {
	const fields: TextChunk[] = [];
	const header: TextTableContent[number] = rows[0] ?? [];
	for (const row of rows.slice(1)) {
		for (const [index, cell] of row.entries()) {
			if (fields.length > 0) {
				fields.push({ __isChunk: true, text: index === 0 ? "\n\n" : "\n" });
			}

			fields.push(...header[index] ?? [], { __isChunk: true, text: "  " }, ...cell ?? []);
		}
	}

	return new StyledText(fields);
}

/** 按实际分配的列宽在原生表格和逐条记录间切换 */
class ResponsiveTable extends BoxRenderable {
	private readonly table: TextTableRenderable;
	private readonly records: TextRenderable;
	private lastContent: TextTableContent | undefined;
	private minimum: number = 0;

	/**
	 * 保留原表格以接收正文后续片段和重新解析的行内样式
	 * @param table OpenTUI 交给 Markdown 文档维护的原生表格
	 */
	public constructor(table: TextTableRenderable) {
		super(table.ctx, { width: "100%", flexShrink: 0 });
		this.table = table;
		this.records = new TextRenderable(table.ctx, {
			width: "100%", flexShrink: 0, wrapMode: "word", visible: false,
		});
		this.add(table);
		this.add(this.records);
		this.onSizeChange = this.fit.bind(this);
	}

	/** 单元格在 renderBlock 返回后统一写入，同一宽度下的流式变更也要同步 */
	public fit(): void {
		if (this.isDestroyed || this.width < 1) {
			return;
		}

		const content: TextTableContent = this.table.content;
		const changed: boolean = this.lastContent !== content;
		if (changed) {
			this.lastContent = content;
			this.minimum = minimumTableWidth(content, this.ctx.widthMethod);
		}

		const stacked: boolean = content.length > 1 && this.width < this.minimum;
		if (stacked && (changed || !this.records.visible)) {
			this.records.content = tableRecords(content);
		}

		// OpenTUI 的跨行选区还会遍历隐藏的原生表格，必须同步关闭选取，避免复制两份
		this.table.selectable = !stacked;
		this.records.selectable = stacked;
		this.table.visible = !stacked;
		this.records.visible = stacked;
	}
}

/**
 * 将 Markdown 块交给同一套终端显示规则，保留解析器的链接和未完成文本
 * @param context 活动渲染上下文
 * @param syntaxStyle 会话共享的语义样式
 * @param theme 当前色板
 */
export function terminalMarkdownOptions(
	context: RenderContext, syntaxStyle: SyntaxStyle, theme: ITerminalTheme,
): MarkdownOptions {
	/**
	 * 支持超链接的终端通常只显示标签，本地路径仍需在标签不同于目标时可核对
	 * @param spans 原生解析后的行内样式片段，保留原链接和范围
	 */
	function showLocalPaths(spans: MarkdownInlineSpan[]): MarkdownInlineSpan[] {
		const output: MarkdownInlineSpan[] = [];
		let label: string = "";
		for (const [index, span] of spans.entries()) {
			output.push(span);
			const target: string | undefined = span.link?.url;
			if (target === undefined) {
				continue;
			}

			// 同一标签可以包含多段强调或代码，只有最后一段补充路径
			label += span.text;
			if (spans[index + 1]?.link?.url === target) {
				continue;
			}

			if (label !== target && isLocalPath(target)) {
				const path: string = safeTerminalText(target).replace(/[\n\t]/gu, " ");
				output.push({ text: ` (${path})`, fg: theme.code, code: true });
			}

			label = "";
		}

		return output;
	}

	/**
	 * 代码和表格可用全宽，普通段落保持适宜的行长
	 * @param block 由 Markdown 解析器识别的块
	 * @param helpers 原生渲染器提供的默认布局
	 */
	function renderBlock(block: MarkdownBlock, helpers: RenderNodeContext): Renderable | undefined {
		if (block.kind === "code") {
			return new TextRenderable(context, {
				content: codeContent(block, theme.diff.context), fg: theme.diff.context.text,
				width: "100%", flexShrink: 0, wrapMode: "char",
			});
		}

		const native: Renderable | undefined = helpers.defaultRender() ?? undefined;
		if (block.kind === "heading" && native instanceof TextRenderable) {
			const heading: Heading = native.parent instanceof Heading ? native.parent : new Heading(native, theme);
			heading.setLevel(block.level ?? 1);
			return heading;
		}

		if (native instanceof TextTableRenderable) {
			const wrapper: ResponsiveTable = native.parent instanceof ResponsiveTable
				? native.parent : new ResponsiveTable(native);
			queueMicrotask(wrapper.fit.bind(wrapper));
			return wrapper;
		}

		if (native !== undefined && (block.kind === "paragraph" || block.kind === "quote" || block.kind === "list")) {
			native.maxWidth = 96;
		}

		return undefined;
	}

	return {
		syntaxStyle, fg: theme.text, renderBlock,
		// 不支持原生超链接时 OpenTUI 已附带原目标
		...(context.capabilities?.hyperlinks === true ? { inlineHook: showLocalPaths, inlineHookFilter: ["["] } : {}),
		tableOptions: { style: "columns", widthMode: "content", cellPaddingX: 0, borderColor: theme.muted },
	};
}
