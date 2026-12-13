import {
	BoxRenderable, type KeyEvent, MarkdownRenderable, measureEditText, type Renderable, RenderableEvents,
	type RenderContext, ScrollBoxRenderable, StyledText, type SyntaxStyle, TextBufferRenderable, TextRenderable,
} from "@opentui/core";

import type { IFilePreview } from "../agent/sessions/filePreview.js";
import { terminalMarkdownOptions, terminalMarkdownStyle } from "./terminalMarkdown.js";
import { safeTerminalText } from "./terminalText.js";
import type { ITerminalTheme } from "./terminalTheme.js";
import { shortenTerminalPath } from "./terminalWelcome.js";

interface IReaderActions {
	/** 退出当前阅读器并恢复来源面板 */
	readonly close: () => void;
	/** 重新核验路径并读取文件 */
	readonly refresh: () => void;
	/** 对已核验的根目录和相对路径执行显式操作 */
	readonly file: (action: "open" | "copy", root: string, path: string) => void;
}

interface IReaderAnchor {
	/** Markdown 顶层块序号，纯文本固定为 0 */
	readonly block: number;
	/** 视口上沿相对正文块的行数，负值保留段前留白 */
	readonly row: number;
	/** 对应显示行在原文中的累计列位置 */
	readonly column?: number | undefined;
	/** 表格或列表没有统一的原文列，按原区块的高度保留阅读进度 */
	readonly extent?: number;
	/** 在查找模式下优先恢复屏幕内的命中 */
	readonly hit?: boolean;
}

const graphemes: Intl.Segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/**
 * 将原文列定位到重排后的显示行，中文字符、制表符及换行使用原生宽度
 * @param body 终端已排版的正文
 * @param column 文本从开头起算的显示列位置
 */
function visualRow(body: TextBufferRenderable, column: number): number {
	let row: number = 0;
	for (const [index, start] of body.lineInfo.lineStartCols.entries()) {
		if (start > column) {
			break;
		}

		row = index;
	}

	return row;
}

/** 只读阅读已核验的文件快照，所有查找与导航都在本地完成 */
export class TerminalFileReader {
	/** 可嵌入单面板或并排布局的阅读区 */
	public readonly view: BoxRenderable;
	private readonly actions: IReaderActions;
	private readonly theme: ITerminalTheme;
	private readonly title: TextRenderable;
	private readonly scope: TextRenderable;
	private readonly body: ScrollBoxRenderable;
	private readonly source: TextRenderable;
	private readonly markdown: MarkdownRenderable;
	private readonly notice: TextRenderable;
	private readonly search: TextRenderable;
	private readonly hint: TextRenderable;
	private columns: number = 0;
	private height: number = 0;
	private path: string = "";
	private file: IFilePreview | undefined;
	private text: string = "";
	private query: string = "";
	private editing: boolean = false;
	private matches: number[] = [];
	private selected: number = 0;
	private hitColumn: number | undefined;
	private pending: IReaderAnchor | undefined;
	private restored: IReaderAnchor | undefined;
	private restoredTop: number = 0;
	private beforeSearch: IReaderAnchor | undefined;
	private beforeRefresh: IReaderAnchor | undefined;

	/**
	 * 沿用对话正文的 Markdown 样式，单独维护只读滚动位置和查找词
	 * @param context 活动的 OpenTUI 绘制上下文
	 * @param theme 当前终端语义色板
	 * @param actions 需要回到宿主处理的显式操作
	 */
	public constructor(context: RenderContext, theme: ITerminalTheme, actions: IReaderActions) {
		this.actions = actions;
		this.theme = theme;
		this.view = new BoxRenderable(context, {
			id: "file-reader", width: "100%", height: "100%", flexDirection: "column", visible: false,
			backgroundColor: theme.background, overflow: "hidden",
		});
		this.title = new TextRenderable(context, { height: 1, flexShrink: 0, fg: theme.code, truncate: true });
		this.scope = new TextRenderable(context, { height: 1, flexShrink: 0, fg: theme.muted, truncate: true });
		this.body = new ScrollBoxRenderable(context, {
			id: "reader-body", width: "100%", minHeight: 1, flexBasis: 0, flexGrow: 1,
			scrollbarOptions: { visible: false },
		});
		const style: SyntaxStyle = terminalMarkdownStyle(context, theme);
		this.markdown = new MarkdownRenderable(context, {
			...terminalMarkdownOptions(context, style, theme), width: "100%", flexShrink: 0, visible: false,
		});
		this.markdown.once(RenderableEvents.DESTROYED, style.destroy.bind(style));
		this.source = new TextRenderable(context, { width: "100%", flexShrink: 0, wrapMode: "char", fg: theme.text });
		this.body.add(this.markdown);
		this.body.add(this.source);
		this.notice = new TextRenderable(context, {
			fg: theme.accent, height: 1, flexShrink: 0, truncate: true, visible: false,
		});
		this.search = new TextRenderable(context, {
			fg: theme.composerText, bg: theme.composer, height: 1, flexShrink: 0, truncate: true, visible: false,
		});
		this.hint = new TextRenderable(context, { fg: theme.muted, flexShrink: 0, maxHeight: 2, wrapMode: "word" });
		this.view.add(this.title);
		this.view.add(this.scope);
		this.view.add(this.body);
		this.view.add(this.notice);
		this.view.add(this.search);
		this.view.add(this.hint);
	}

	/**
	 * 切换布置或临时让出焦点给审批，恢复时等待真实栏宽完成排版
	 * @param columns 当前面板的可用列数
	 * @param height 当前面板的可用行数
	 * @param visible 本轮能否接收用户操作
	 */
	public update(columns: number, height: number, visible: boolean): void {
		if (this.columns === columns && this.height === height && visible === this.view.visible) {
			return;
		}

		if (this.view.visible && this.file !== undefined) {
			this.restore(this.anchor());
		}

		this.view.visible = visible;
		this.columns = columns;
		this.height = height;
		this.draw();
	}

	/**
	 * 撤下上次结果，只有刷新同一路径时才保留查找与阅读位置
	 * @param path 正在核验的路径
	 * @param refresh 是否手动重新读取当前文件
	 */
	public loading(path: string, refresh: boolean): void {
		if (!refresh) {
			this.query = "";
			this.selected = 0;
			this.beforeSearch = undefined;
			this.beforeRefresh = undefined;
		} else if (this.file !== undefined) {
			this.beforeRefresh = this.anchor();
		}

		this.editing = false;
		this.path = path;
		this.file = undefined;
		this.matches = [];
		this.hitColumn = undefined;
		this.text = "";
		this.pending = undefined;
		this.restored = undefined;
		this.markdown.visible = false;
		this.markdown.content = "";
		this.source.visible = true;
		this.source.fg = this.theme.muted;
		this.source.content = refresh ? "正在刷新…" : "正在读取…";
		this.body.scrollTo(0);
		this.notice.visible = false;
		this.draw();
	}

	/**
	 * 对当前请求的只读快照重新排版
	 * @param file 后端核验过的根目录、相对路径与加载范围
	 */
	public show(file: IFilePreview): void {
		this.file = file;
		this.path = file.path;
		this.text = safeTerminalText(file.text);
		this.source.fg = this.theme.text;
		if (this.isMarkdown) {
			this.markdown.content = this.text;
		}

		this.find(this.query, this.selected);
		if (this.beforeRefresh !== undefined && this.beforeRefresh.hit !== true) {
			this.restore(this.beforeRefresh);
		}

		this.beforeRefresh = undefined;
	}

	/**
	 * 显示可退出及重试的失败原因
	 * @param message 当前文件读取失败的诊断
	 */
	public fail(message: string): void {
		this.file = undefined;
		this.markdown.visible = false;
		this.source.visible = true;
		this.source.fg = this.theme.error;
		this.source.content = safeTerminalText(message);
		this.draw();
	}

	/**
	 * 展示当前文件的复制或外部打开结果
	 * @param message 来自宿主的操作反馈
	 */
	public report(message: string): void {
		this.notice.content = safeTerminalText(message).replace(/[\n\t]/gu, " ");
		this.notice.visible = true;
	}

	/** 判断能否显示排版后的 Markdown */
	private get isMarkdown(): boolean {
		return this.text !== "" && /\.(?:md|markdown|mdown|mkd)$/iu.test(this.path);
	}

	/** 按当前真实渲染树获取用于定位的块 */
	private blocks(): Renderable[] {
		return this.markdown.visible ? this.markdown.getChildren() : [this.source];
	}

	/** 在缩放及隐藏前保存第一个可见块的原文位置 */
	private anchor(): IReaderAnchor {
		if (this.pending !== undefined) {
			return this.pending;
		}

		// 未滚动时保留原文锚点，按每次换行后的行首重新取列会不断向前漂移
		if (this.restored !== undefined && this.body.scrollTop === this.restoredTop) {
			return this.restored;
		}

		const top: number = this.body.viewport.screenY;
		if (this.hitColumn !== undefined) {
			const inset: number = this.source.screenY + visualRow(this.source, this.hitColumn) - top;
			if (inset >= 0 && inset < this.body.viewport.height) {
				return { block: 0, row: -inset, column: this.hitColumn, hit: true };
			}
		}

		for (const [block, node] of this.blocks().entries()) {
			const row: number = top - node.screenY;
			if (row < node.height) {
				const column: number | undefined = node instanceof TextBufferRenderable
					? node.lineInfo.lineStartCols[row] : undefined;
				return { block, row, column, extent: node.height };
			}
		}

		return { block: 0, row: 0 };
	}

	/**
	 * 连续调整宽度或输入查找词时只应用最后一次定位
	 * @param anchor 当前正文经重排后需要恢复的锚点
	 */
	private restore(anchor: IReaderAnchor): void {
		if (this.pending === undefined) {
			this.body.afterLayout(this.locate.bind(this));
		}

		this.pending = anchor;
	}

	/** 由原生滚动区在排版后、绘制前定位到相应显示行 */
	private locate(): void {
		const anchor: IReaderAnchor | undefined = this.pending;
		this.pending = undefined;
		if (anchor === undefined) {
			return;
		}

		const block: Renderable | undefined = this.blocks()[anchor.block];
		if (block === undefined) {
			this.body.scrollTo(Infinity);
			return;
		}

		const inset: number = Math.max(0, Math.min(-anchor.row, this.body.viewport.height - 1));
		let line: number = anchor.row;
		if (anchor.column !== undefined && block instanceof TextBufferRenderable) {
			line = visualRow(block, anchor.column) - inset;
		} else if (anchor.extent !== undefined && anchor.extent !== block.height && anchor.row > 0) {
			// 窄屏表格转为逐条记录后表头并入每条数据，留出首行避免跳过原记录
			line = Math.floor((anchor.row - 1) * block.height / Math.max(1, anchor.extent));
		}

		this.body.scrollBy(block.screenY - this.body.viewport.screenY + line);
		this.restored = anchor;
		this.restoredTop = this.body.scrollTop;
	}

	/**
	 * 查找原文而非排版符号，避免表格布局变化、同一单元格重复显示表头影响命中数
	 * @param query 用户输入的单行文字
	 * @param selected 刷新前所在的命中序号
	 */
	private find(query: string, selected: number = 0): void {
		this.query = query;
		this.matches = [];
		if (query !== "") {
			const pattern: RegExp = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "giu");
			for (const match of this.text.matchAll(pattern)) {
				this.matches.push(match.index);
			}
		}

		this.selected = Math.max(0, Math.min(selected, this.matches.length - 1));
		this.markdown.visible = this.isMarkdown && this.matches.length === 0;
		this.source.visible = !this.markdown.visible;
		this.highlight();
	}

	/** 从同一份原文生成可复制的正文，高亮仅改变命中项样式 */
	private highlight(): void {
		const start: number | undefined = this.matches[this.selected];
		if (start !== undefined) {
			const prefix: string = this.text.slice(0, start);
			const end: number = start + this.query.length;
			this.source.content = new StyledText([
				{ __isChunk: true, text: prefix },
				{ __isChunk: true, text: this.text.slice(start, end), fg: this.theme.selectionText,
					bg: this.theme.selection, attributes: this.theme.selectionAttributes },
				{ __isChunk: true, text: this.text.slice(end) },
			]);
			this.hitColumn = measureEditText(prefix, { widthMethod: this.view.ctx.widthMethod });
			this.restore({ block: 0, row: -2, column: this.hitColumn, hit: true });
		} else {
			this.hitColumn = undefined;
			this.source.content = this.text === "" ? "（空文件）" : this.text;
			if (this.beforeSearch !== undefined) {
				this.restore(this.beforeSearch);
			}
		}

		this.draw();
	}

	/**
	 * 只接受查找输入状态中的粘贴或普通字符
	 * @param text 终端输入或粘贴的文字
	 */
	public appendQuery(text: string): void {
		if (this.view.visible && this.editing) {
			const query: string = this.query + safeTerminalText(text).replace(/[\n\t]/gu, "");
			this.find(query.slice(0, 256).replace(/[\uD800-\uDBFF]$/u, ""));
		}
	}

	/**
	 * 处理阅读器独占的按键，重复键只用于滚动和查找输入
	 * @param key 宿主已确认归属并拦截的事件
	 */
	public key(key: KeyEvent): void {
		if (!this.view.visible || key.eventType === "release" || key.ctrl || key.meta || key.option ||
			key.super === true || key.hyper === true) {
			return;
		}

		this.notice.visible = false;
		const press: boolean = key.eventType === "press" && key.repeated !== true;
		if (this.editing) {
			if (key.name === "escape" && press) {
				this.editing = false;
				this.find("");
			} else if (key.name === "return" && press) {
				this.editing = false;
				this.draw();
			} else if (key.name === "backspace") {
				const end: number = Array.from(graphemes.segment(this.query)).at(-1)?.index ?? 0;
				this.find(this.query.slice(0, end));
			} else if (/^[^\p{Cc}]+$/u.test(key.sequence)) {
				this.appendQuery(key.sequence);
			}

			return;
		}

		if (key.name === "up" || key.name === "down" || key.name === "pageup" || key.name === "pagedown") {
			const rows: number = key.name.startsWith("page") ? Math.max(1, this.body.viewport.height - 1) : 1;
			this.body.scrollBy(key.name.endsWith("up") ? -rows : rows);
		} else if (key.name === "home" || key.name === "end") {
			this.body.scrollTo(key.name === "home" ? 0 : Infinity);
		} else if (press && key.name === "escape") {
			this.actions.close();
		} else if (press && key.name === "g") {
			this.actions.refresh();
		} else if (press && this.file !== undefined) {
			if (key.sequence === "/" || key.name === "/") {
				if (this.query === "") {
					this.beforeSearch = this.anchor();
				}

				this.editing = true;
				this.find("");
			} else if (key.name === "n" && this.matches.length > 0) {
				const count: number = this.matches.length;
				this.selected = (this.selected + count + (key.shift ? -1 : 1)) % count;
				this.highlight();
			} else if (key.name === "y" || key.name === "o") {
				this.actions.file(key.name === "y" ? "copy" : "open", this.file.root, this.file.path);
			}
		}
	}

	/** 路径、加载范围和返回入口始终保留在正文之外 */
	private draw(): void {
		const method: RenderContext["widthMethod"] = this.view.ctx.widthMethod;
		this.title.content = "只读 · " + shortenTerminalPath(this.path, this.columns - 7, method);
		this.scope.visible = this.file !== undefined;
		this.search.visible = this.file !== undefined && (this.editing || this.query !== "");
		if (this.file === undefined) {
			this.hint.content = "Esc 返回  G 重新读取";
			return;
		}

		const lines: number = this.text === "" ? 0 : this.text.split("\n").length;
		const range: string = this.file.truncated ? "已截断 · 仅查找已加载" : "全文 · 已加载";
		const mode: string = this.isMarkdown && this.source.visible ? " · 原文" : "";
		this.scope.content = `${range} ${String(lines)} 行${mode}`;
		this.scope.fg = this.file.truncated ? this.theme.strong : this.theme.muted;
		const result: string = this.query === "" ? "查找原文" : this.matches.length === 0 ? "无匹配"
			: `${String(this.selected + 1)}/${String(this.matches.length)}`;
		const query: string = shortenTerminalPath(this.query, this.columns - 16, method);
		this.search.content = `${result}  /${query}${this.editing ? "▏" : ""}`;
		const navigation: string = this.matches.length === 0 ? "↑↓ 滚动  PgUp/PgDn 翻页" : "n/N 下个/上个";
		const gap: string = this.columns < 72 ? "\n" : "  ";
		this.hint.content = this.editing ? "Esc 取消查找  Enter 确定" :
			`Esc 返回  / 查找  ${navigation}${gap}G 刷新  Y 复制路径  O VS Code`;
	}
}
