import { BoxRenderable, type KeyEvent, type RenderContext, TextRenderable } from "@opentui/core";

import type { IFileReferencePreview } from "../agent/sessions/fileReferences.js";
import type { ITerminalTheme } from "./terminalTheme.js";
import { safeTerminalText } from "./terminalTranscript.js";

export interface IFilePickerSource {
	/** 列出当前工作区中可浏览的相对路径 */
	readonly fileReferencePaths: (signal: AbortSignal) => Promise<readonly string[]>;
	/** 只为用户选定的文件读取预览 */
	readonly previewFileReference: (path: string, signal: AbortSignal) => Promise<IFileReferencePreview>;
}

interface IFilePreview {
	/** 当前正在预览的相对路径 */
	readonly path: string;
	/** 返回列表时及时中止该次文件读取 */
	readonly lifetime: AbortController;
	/** 文件读取成功后，供渲染和插入使用的预览 */
	content?: IFileReferencePreview;
}

const maxRows: number = 8;
const queryGraphemes: Intl.Segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/**
 * 将文件名、文件行和错误限制在单行，避免文件内容改变选择器布局
 * @param value 原始路径、文件行或诊断
 */
function pickerLine(value: string): string {
	return safeTerminalText(value).replace(/[\n\t]/gu, " ");
}

/** 在输入框附近按路径筛选和预览引用 */
export class TerminalFilePicker {
	/** 可加入输入区上方的原生面板 */
	public readonly view: BoxRenderable;
	private readonly heading: TextRenderable;
	private readonly hint: TextRenderable;
	private readonly rows: TextRenderable[] = [];
	private readonly source: IFilePickerSource;
	private readonly theme: ITerminalTheme;
	private lifetime: AbortController | undefined;
	private query: string = "";
	private paths: readonly string[] = [];
	private matches: readonly string[] = [];
	private selected: number = 0;
	private first: number = 0;
	private capacity: number = maxRows;
	private working: boolean = false;
	private error: string | undefined;
	private preview: IFilePreview | undefined;

	/**
	 * 安装可复用的选择器面板及其数据入口
	 * @param context 当前 OpenTUI 渲染上下文
	 * @param theme 主界面派生的颜色
	 * @param source 文件路径与预览查询入口
	 */
	public constructor(context: RenderContext, theme: ITerminalTheme, source: IFilePickerSource) {
		this.source = source;
		this.theme = theme;
		this.view = new BoxRenderable(context, {
			id: "file-reference-picker", width: "100%", flexDirection: "column", flexShrink: 0,
			visible: false, overflow: "hidden",
		});
		this.heading = new TextRenderable(context, { fg: theme.accent, height: 1, flexShrink: 0, truncate: true });
		this.hint = new TextRenderable(context, { fg: theme.muted, height: 1, flexShrink: 0, truncate: true });
		this.view.add(this.heading);
		for (let index: number = 0; index < maxRows; index++) {
			const row: TextRenderable = new TextRenderable(context, { flexShrink: 0, height: 1, truncate: true });
			this.rows.push(row);
			this.view.add(row);
		}

		this.view.add(this.hint);
	}

	/** 创建与一次选择操作绑定的列表请求 */
	public open(): void {
		this.close();
		const lifetime: AbortController = new AbortController();
		this.lifetime = lifetime;
		this.view.visible = true;
		this.working = true;
		this.draw();
		void this.loadPaths(lifetime.signal);
	}

	/** 关闭面板并停止应用迟到的读取结果 */
	public close(): void {
		this.lifetime?.abort();
		this.preview?.lifetime.abort();
		this.lifetime = undefined;
		this.view.visible = false;
		this.query = "";
		this.paths = [];
		this.matches = [];
		this.selected = 0;
		this.first = 0;
		this.working = false;
		this.error = undefined;
		this.preview = undefined;
	}

	/**
	 * 为文件行保留固定标题和帮助的位置
	 * @param rows 面板当前可用的行数
	 */
	public resize(rows: number): void {
		const capacity: number = Math.max(0, Math.min(maxRows, rows - 2));
		this.hint.visible = rows >= 2;
		if (this.capacity !== capacity) {
			this.capacity = capacity;
			this.draw();
		}
	}

	/**
	 * 消费选择器按键，确认预览时返回待插入的引用
	 * @param key 当前真实按键
	 */
	public handleKey(key: KeyEvent): string | undefined {
		if (key.ctrl || key.meta || key.option || key.super === true || key.hyper === true) {
			return undefined;
		}

		if (key.name === "return" || key.name === "tab") {
			if (key.eventType !== "press" || key.repeated === true || this.working) {
				return undefined;
			}

			if (this.preview?.content !== undefined) {
				return this.preview.content.reference;
			}

			const path: string | undefined = this.matches[this.selected];
			const signal: AbortSignal | undefined = this.lifetime?.signal;
			if (path !== undefined && signal !== undefined) {
				void this.loadPreview(path, signal);
			}
		} else if (key.name === "left" || key.name === "backspace") {
			if (this.preview !== undefined) {
				this.preview.lifetime.abort();
				this.preview = undefined;
				this.working = false;
				this.error = undefined;
				this.draw();
			} else if (key.name === "backspace" && this.query !== "") {
				const end: number = Array.from(queryGraphemes.segment(this.query)).at(-1)?.index ?? 0;
				this.query = this.query.slice(0, end);
				this.filter();
			}
		} else if (this.preview === undefined) {
			if (key.name === "up" || key.name === "down" || key.name === "pageup" || key.name === "pagedown") {
				const page: number = key.name.startsWith("page") ? Math.max(1, this.capacity) : 1;
				const step: number = key.name === "up" || key.name === "pageup" ? -page : page;
				this.selected = Math.max(0, Math.min(this.selected + step, this.matches.length - 1));
				this.error = undefined;
				this.draw();
			} else if (/^[^\p{Cc}]+$/u.test(key.sequence)) {
				this.appendQuery(key.sequence);
			}
		}

		return undefined;
	}

	/**
	 * 把键入或粘贴的路径片段用于筛选，保持原稿不变
	 * @param text 来自真实输入的片段
	 */
	public appendQuery(text: string): void {
		if (this.preview === undefined) {
			this.query = (this.query + text.replace(/\p{Cc}/gu, "")).slice(0, 512).replace(/[\uD800-\uDBFF]$/u, "");
			this.filter();
		}
	}

	/**
	 * 拉取与当前选择器生命周期绑定的列表
	 * @param signal 关闭后失效的信号
	 */
	private async loadPaths(signal: AbortSignal): Promise<void> {
		try {
			const paths: readonly string[] = await this.source.fileReferencePaths(signal);
			if (!signal.aborted) {
				this.paths = paths;
				this.working = false;
				this.filter();
			}
		} catch (error) {
			if (!signal.aborted) {
				this.working = false;
				this.error = error instanceof Error ? error.message : "无法列出文件。";
				this.draw();
			}
		}
	}

	/**
	 * 在列表确认后读取选中项，识别退回或关闭后的迟到值
	 * @param path 选中的相对路径
	 * @param signal 当前选择器的关闭信号
	 */
	private async loadPreview(path: string, signal: AbortSignal): Promise<void> {
		const lifetime: AbortController = new AbortController();
		const preview: IFilePreview = { path, lifetime };
		const previewSignal: AbortSignal = AbortSignal.any([signal, lifetime.signal]);
		this.preview = preview;
		this.error = undefined;
		this.working = true;
		this.draw();
		try {
			const content: IFileReferencePreview = await this.source.previewFileReference(path, previewSignal);
			if (!previewSignal.aborted) {
				preview.content = content;
			}
		} catch (error) {
			if (!previewSignal.aborted) {
				this.error = error instanceof Error ? error.message : "无法预览文件。";
			}
		} finally {
			if (!previewSignal.aborted) {
				this.working = false;
				this.draw();
			}
		}
	}

	/** 更新路径匹配并从第一条结果开始浏览 */
	private filter(): void {
		const query: string = this.query.toLowerCase();
		/** 按大小写无关的文件路径子串筛选 */
		function matchesQuery(path: string): boolean {
			return path.toLowerCase().includes(query);
		}

		this.matches = query === "" ? this.paths : this.paths.filter(matchesQuery);
		this.selected = 0;
		this.first = 0;
		this.draw();
	}

	/** 绘制当前查询、有限结果或已加载的文本预览 */
	private draw(): void {
		const preview: IFilePreview | undefined = this.preview;
		this.heading.content = `@ ${pickerLine(preview === undefined ? `查找文件 ${this.query}` : preview.path)}`;
		if (preview === undefined) {
			this.first = Math.max(0, Math.min(this.selected, Math.max(this.first, this.selected - this.capacity + 1)));
		}

		for (const [index, row] of this.rows.entries()) {
			const text: string | undefined = preview === undefined ? this.matches[this.first + index]
				: preview.content?.lines[index];
			row.visible = index < this.capacity && text !== undefined;
			if (row.visible && text !== undefined) {
				const selected: boolean = preview === undefined && this.selected === this.first + index;
				row.content = `${selected ? "› " : "  "}${pickerLine(text)}`;
				row.fg = selected ? this.theme.selectionText : this.theme.text;
				row.bg = selected ? this.theme.selection : this.theme.background;
				row.attributes = selected ? this.theme.selectionAttributes : 0;
			}
		}

		const total: string = String(this.matches.length);
		const count: string = this.matches.length === 0 ? "没有匹配文件" : `${String(this.selected + 1)}/${total}`;
		const content: IFileReferencePreview | undefined = preview?.content;
		const lineRange: string = content === undefined ? "" : ` L1–L${String(content.lines.length)}`;
		const hint: string = preview === undefined ? `${count} · ↑↓/PgUp/PgDn · Enter 预览 · Esc 关闭`
			: `Enter 插入${lineRange} · ← 返回 · Esc 关闭${content?.truncated === true ? " · 部分预览" : ""}`;
		this.hint.content = pickerLine(this.error ?? (this.working ? "正在读取…" : hint));
	}
}
