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
	/** 选中项改变或关闭时中止文件读取 */
	readonly lifetime: AbortController;
	/** 文件读取成功后，供渲染和插入使用的预览 */
	content?: IFileReferencePreview;
	/** 读取失败时显示在选中路径下方的诊断 */
	error?: string;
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
	private loadingPaths: boolean = false;
	private pathsError: string | undefined;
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
		this.loadingPaths = true;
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
		this.loadingPaths = false;
		this.pathsError = undefined;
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
	 * 移动选中项、修改查询或返回待插入的引用
	 * @param key 当前真实按键
	 */
	public handleKey(key: KeyEvent): string | undefined {
		if (key.eventType === "release" || key.ctrl || key.meta || key.option || key.super === true || key.hyper === true) {
			return undefined;
		}

		if (key.name === "return" || key.name === "tab") {
			return key.eventType === "press" && key.repeated !== true ? this.preview?.content?.reference : undefined;
		}

		if (key.name === "backspace") {
			const end: number = Array.from(queryGraphemes.segment(this.query)).at(-1)?.index ?? 0;
			this.query = this.query.slice(0, end);
			this.filter();
		} else if (key.name === "up" || key.name === "down" || key.name === "pageup" || key.name === "pagedown") {
			const page: number = key.name.startsWith("page") ? Math.max(1, this.matchCapacity) : 1;
			const step: number = key.name === "up" || key.name === "pageup" ? -page : page;
			this.selected = Math.max(0, Math.min(this.selected + step, this.matches.length - 1));
			this.previewSelected();
			this.draw();
		} else if (/^[^\p{Cc}]+$/u.test(key.sequence)) {
			this.appendQuery(key.sequence);
		}

		return undefined;
	}

	/**
	 * 把键入或粘贴的路径片段用于筛选，保持原稿不变
	 * @param text 来自真实输入的片段
	 */
	public appendQuery(text: string): void {
		this.query = (this.query + text.replace(/\p{Cc}/gu, "")).slice(0, 512).replace(/[\uD800-\uDBFF]$/u, "");
		this.filter();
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
				this.loadingPaths = false;
				this.filter();
			}
		} catch (error) {
			if (!signal.aborted) {
				this.loadingPaths = false;
				this.pathsError = error instanceof Error ? error.message : "无法列出文件";
				this.draw();
			}
		}
	}

	/** 确保只有当前选中项的预览可见或可插入 */
	private previewSelected(): void {
		const path: string | undefined = this.matches[this.selected];
		if (path === this.preview?.path) {
			return;
		}

		this.preview?.lifetime.abort();
		this.preview = undefined;
		if (path !== undefined && this.lifetime !== undefined) {
			const preview: IFilePreview = { path, lifetime: new AbortController() };
			this.preview = preview;
			void this.loadPreview(preview);
		}
	}

	/**
	 * 读取选中项并忽略切换选中项或关闭后的迟到值
	 * @param preview 与单次文件读取绑定的预览
	 */
	private async loadPreview(preview: IFilePreview): Promise<void> {
		const signal: AbortSignal = preview.lifetime.signal;
		try {
			const content: IFileReferencePreview = await this.source.previewFileReference(preview.path, signal);
			if (!signal.aborted) {
				preview.content = content;
			}
		} catch (error) {
			if (!signal.aborted) {
				preview.error = error instanceof Error ? error.message : "无法预览文件";
			}
		} finally {
			if (!signal.aborted) {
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
		this.previewSelected();
		this.draw();
	}

	/** 至少为预览留一行，其余空间用于导航文件时保持路径窗口稳定 */
	private get matchCapacity(): number {
		return this.matches.length === 0 ? this.capacity : Math.ceil(this.capacity / 2);
	}

	/** 在同一面板保持当前查询、文件结果、预览和操作提示可见 */
	private draw(): void {
		const preview: IFilePreview | undefined = this.preview;
		const content: IFileReferencePreview | undefined = preview?.content;
		const previewStatus: string | undefined = preview !== undefined && content === undefined
			? preview.error ?? "正在读取预览…" : undefined;
		const count: string = this.matches.length === 0 ? ""
			: ` ${String(this.selected + 1)}/${String(this.matches.length)}`;
		const query: string = this.query === "" ? "" : ` · ${this.query}`;
		const matchRows: number = Math.min(Math.max(1, this.matches.length), this.matchCapacity);
		const empty: string = this.pathsError ?? (this.loadingPaths ? "正在读取文件列表…" : "没有匹配文件");
		const compact: string = this.capacity === 0 ? ` · ${preview?.path ?? empty}` : "";
		this.heading.content = pickerLine(`@ 查找文件${count}${query}${compact}`);
		this.first = Math.max(0, Math.min(this.selected, this.matches.length - matchRows,
			Math.max(this.first, this.selected - matchRows + 1)));

		for (const [index, row] of this.rows.entries()) {
			const isMatch: boolean = index < matchRows;
			const path: string | undefined = isMatch ? this.matches[this.first + index] : undefined;
			const previewLine: number = index - matchRows;
			const text: string | undefined = isMatch ? path ?? empty
				: content?.lines[previewLine] ?? (previewLine === 0 ? previewStatus : undefined);
			const selected: boolean = path !== undefined && this.selected === this.first + index;
			row.visible = index < this.capacity && text !== undefined;
			if (row.visible && text !== undefined) {
				const prefix: string = selected ? "› " : previewLine === 0 ? "预览 · " : "  ";
				const error: boolean = isMatch ? this.pathsError !== undefined : preview?.error !== undefined;
				row.content = `${prefix}${pickerLine(text)}`;
				row.fg = selected ? this.theme.selectionText : error ? this.theme.error : this.theme.text;
				row.bg = selected ? this.theme.selection : this.theme.background;
				row.attributes = selected ? this.theme.selectionAttributes : 0;
			}
		}

		const insert: string = content === undefined ? "" : `Enter 插入 L1–L${String(content.lines.length)} · `;
		const navigation: string = this.matches.length > 1 ? " · ↑↓/PgUp/PgDn 选择" : "";
		const previewRows: number = this.capacity - matchRows;
		let status: string = "";
		if (previewRows === 0 && previewStatus !== undefined) {
			status = ` · ${previewStatus}`;
		} else if (content !== undefined && (content.truncated || content.lines.length > previewRows)) {
			status = " · 部分预览";
		}

		this.hint.content = pickerLine(`${insert}Esc 取消${navigation}${status}`);
	}
}
