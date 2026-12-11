import {
	bold, BoxRenderable, dim, type KeyEvent, measureEditText, type RenderContext, ScrollBoxRenderable, t,
	TextareaRenderable, TextAttributes, TextRenderable,
} from "@opentui/core";

import type { ITerminalChoice } from "./terminalChoice.js";
import type { ITerminalTheme } from "./terminalTheme.js";
import { safeTerminalText } from "./terminalTranscript.js";

export interface ISettingsItem {
	/** 显示在标题同行的简短值或状态 */
	readonly value?: string | undefined;
	/** 高亮时展示的完整详情 */
	readonly detail?: string | undefined;
	/** 除标题与状态以外可用于查找的内容，例如模型 ID */
	readonly keywords?: string | undefined;
}

export interface ISettingsScreen {
	/** 与操作列表的索引对应，每项都可省略详细信息 */
	readonly items?: readonly (ISettingsItem | undefined)[];
	/** 打开后默认高亮的操作索引 */
	readonly selected?: number;
	/** 是否允许按 / 筛选可见的选项 */
	readonly filterable?: boolean;
	/** 是否从当前页面返回上一级 */
	readonly back?: boolean;
	/** 在当前页面直接编辑自由文本时预填的内容 */
	readonly editValue?: string;
	/** 独立的凭据输入，任何原始值都不进入页面状态 */
	readonly secretInput?: boolean;
	/** 刚完成操作或校验的反馈 */
	readonly notice?: string | undefined;
}

/** 为设置及模型选择独占焦点，保留对话草稿与滚动位置 */
export class TerminalSettings {
	/** 与对话布局并列，打开时覆盖终端内容 */
	public readonly view: BoxRenderable;
	private readonly theme: ITerminalTheme;
	private readonly title: TextRenderable;
	private readonly summary: TextRenderable;
	private readonly filter: TextRenderable;
	private readonly rows: TextRenderable[] = [];
	private readonly empty: TextRenderable;
	private readonly detailView: ScrollBoxRenderable;
	private readonly detail: TextRenderable;
	private readonly editor: TextareaRenderable;
	private readonly secretMask: TextRenderable;
	private readonly notice: TextRenderable;
	private readonly hint: TextRenderable;
	private choice: ITerminalChoice | undefined;
	private shown: number[] = [];
	private index: number = 0;
	private pageSize: number = 1;
	private width: number = 1;
	private height: number = 0;
	private filtering: boolean = false;
	private query: string = "";
	#secret: string = "";

	/**
	 * 创建共享的设置页面、模型列表及单字段编辑器
	 * @param context 当前终端上下文
	 * @param theme 当前终端色板
	 */
	public constructor(context: RenderContext, theme: ITerminalTheme) {
		this.theme = theme;
		this.view = new BoxRenderable(context, {
			id: "session-settings", height: "100%", flexDirection: "column", visible: false,
			backgroundColor: theme.background,
		});
		this.title = new TextRenderable(context, {
			width: "100%", height: 1, flexShrink: 0, fg: theme.accent, attributes: TextAttributes.BOLD, truncate: true,
		});
		this.summary = new TextRenderable(context, {
			width: "100%", flexShrink: 0, maxHeight: 3, wrapMode: "word", fg: theme.muted,
		});
		this.filter = new TextRenderable(context, {
			width: "100%", height: 1, flexShrink: 0, truncate: true, fg: theme.muted,
		});
		this.view.add(this.title);
		this.view.add(this.summary);
		this.view.add(this.filter);
		for (let slot: number = 0; slot < 12; slot++) {
			const row: TextRenderable = new TextRenderable(context, {
				width: "100%", height: 1, flexShrink: 0, truncate: true, visible: false,
			});
			this.rows.push(row);
			this.view.add(row);
		}

		this.empty = new TextRenderable(context, {
			width: "100%", height: 1, flexShrink: 0, truncate: true, fg: theme.muted,
		});
		this.detailView = new ScrollBoxRenderable(context, {
			width: "100%", flexShrink: 0, scrollbarOptions: { visible: false },
		});
		this.detail = new TextRenderable(context, { width: "100%", wrapMode: "word", fg: theme.muted });
		this.detailView.add(this.detail);
		this.editor = new TextareaRenderable(context, {
			width: "100%", height: 1, flexShrink: 0, visible: false, wrapMode: "none",
			backgroundColor: theme.composer, focusedBackgroundColor: theme.composer,
			textColor: theme.text, placeholderColor: theme.muted,
		});
		this.secretMask = new TextRenderable(context, {
			width: "100%", height: 1, flexShrink: 0, visible: false, truncate: true, bg: theme.composer,
		});
		this.notice = new TextRenderable(context, {
			width: "100%", flexShrink: 0, maxHeight: 2, wrapMode: "word", fg: theme.accent,
		});
		this.hint = new TextRenderable(context, {
			width: "100%", height: 1, flexShrink: 0, truncate: true, fg: theme.muted,
		});
		this.view.add(this.empty);
		this.view.add(this.detailView);
		this.view.add(this.editor);
		this.view.add(this.secretMask);
		this.view.add(this.notice);
		this.view.add(this.hint);
	}

	/** 获取已经显示的页面编号 */
	public get id(): string | undefined {
		return this.choice?.id;
	}

	/** 获取未经过滤的原始操作索引 */
	public get selected(): number | undefined {
		return this.editing ? this.choice?.freeTextIndex : this.shown[this.index];
	}

	/** 是否应将普通按键交给设置编辑器 */
	public get editing(): boolean {
		return this.editor.visible || this.secretEditing;
	}

	/** 密钥由键盘事件处理，普通文本编辑器永远不持有密钥 */
	public get secretEditing(): boolean {
		return this.secretMask.visible;
	}

	/** 提交当前输入，立即清除本地密钥缓冲 */
	public takeAnswer(): string {
		if (!this.secretEditing) {
			return this.editor.plainText;
		}

		const answer: string = this.#secret;
		this.#secret = "";
		this.drawSecret();
		return answer;
	}

	/**
	 * 按窗口高度限制可见列表长度，并始终留出操作提示
	 * @param width 当前对话区域的终端列数
	 * @param height 当前终端行数
	 */
	public resize(width: number, height: number): void {
		this.view.width = width;
		this.width = width;
		this.height = height;
		this.draw();
	}

	/**
	 * 打开新页面或在关闭时释放编辑器的焦点
	 * @param choice 控制器的设置页面状态
	 */
	public show(choice: ITerminalChoice | undefined): void {
		this.view.visible = choice !== undefined;
		if (this.choice?.id === choice?.id) {
			return;
		}

		const editValue: string | undefined = choice?.menu?.editValue;
		const reuseEditor: boolean = this.editor.visible && editValue === this.editor.plainText;
		this.choice = choice;
		this.#secret = "";
		this.filtering = false;
		this.query = "";
		this.editor.visible = editValue !== undefined;
		this.secretMask.visible = choice?.menu?.secretInput === true;
		this.drawSecret();
		if (editValue === undefined) {
			this.editor.blur();
		} else {
			this.editor.placeholder = choice?.freeTextPlaceholder ?? "";
			if (!reuseEditor) {
				this.editor.setText(editValue);
				this.editor.cursorOffset = this.editor.editBuffer.stringIndexToCellOffset(editValue.length);
			}

			this.editor.focus();
		}

		this.title.content = safeTerminalText(choice?.title ?? "");
		this.summary.content = safeTerminalText(choice?.text ?? "");
		this.notice.content = safeTerminalText(choice?.menu?.notice ?? "");
		this.applyFilter(choice?.menu?.selected);
	}

	/**
	 * 向私有缓冲写入 API Key 或其环境变量引用，不经编辑器或通用粘贴入口
	 * @param text 本次键入或粘贴的可打印字符
	 */
	public appendSecret(text: string): void {
		if (this.secretEditing && /^[ -~]+$/u.test(text)) {
			this.#secret += text;
			this.drawSecret();
		}
	}

	/** 删除最后键入的凭据字符 */
	public deleteSecretCharacter(): void {
		this.#secret = this.#secret.slice(0, -1);
		this.drawSecret();
	}

	/** 只绘制是否已经输入，避免密钥出现在屏幕和文本编辑状态 */
	private drawSecret(): void {
		this.secretMask.content = this.#secret === "" ? "输入或粘贴密钥" : "••••••••";
		this.secretMask.fg = this.#secret === "" ? this.theme.muted : this.theme.text;
	}

	/**
	 * 处理筛选文本和当前选择列表独占的快捷键
	 * @param key 当前终端解析的按键
	 */
	public filterKey(key: KeyEvent): boolean {
		if (this.choice?.menu?.filterable !== true || key.ctrl || key.meta || key.option ||
			key.super === true || key.hyper === true || key.eventType !== "press") {
			return false;
		}

		if (!this.filtering && key.name === "/" && key.repeated !== true) {
			this.filtering = true;
			this.draw();
			return true;
		}

		if (!this.filtering) {
			return false;
		}

		if (key.name === "backspace") {
			this.query = Array.from(this.query).slice(0, -1).join("");
			this.applyFilter();
			return true;
		}

		return /^[^\p{Cc}\p{Cs}]+$/u.test(key.sequence) && this.addFilterText(key.sequence);
	}

	/**
	 * 将已输入或粘贴的文字加到当前筛选条件
	 * @param text 用户提供的搜索文字
	 */
	public addFilterText(text: string): boolean {
		if (!this.filtering) {
			return false;
		}

		this.query = Array.from(this.query + safeTerminalText(text).replace(/\s+/gu, " ")).slice(0, 100).join("");
		this.applyFilter();
		return true;
	}

	/** Esc 先清除筛选，下一次 Esc 返回或退出页面 */
	public clearFilter(): boolean {
		if (!this.filtering) {
			return false;
		}

		this.filtering = false;
		this.query = "";
		this.applyFilter(this.choice?.menu?.selected);
		return true;
	}

	/**
	 * 在筛选结果中导航，翻页时跳过一组可见项目
	 * @param direction 向前或向后浏览
	 * @param page 是否移动整页
	 */
	public move(direction: -1 | 1, page: boolean): void {
		this.index = Math.max(0, Math.min(this.shown.length - 1, this.index + direction * (page ? this.pageSize : 1)));
		this.detailView.scrollTo(0);
		this.draw();
	}

	/**
	 * 查看选项详情未能同时展示的多行信息
	 * @param direction 向上或向下翻阅
	 */
	public scrollDetail(direction: -1 | 1): void {
		this.detailView.scrollBy(direction, "viewport");
	}

	/**
	 * 根据可见标签、状态及模型 ID 重建列表，同时保留原操作索引
	 * @param selected 重新打开或清空筛选时要高亮的操作
	 */
	private applyFilter(selected?: number): void {
		const query: string = this.query.trim().toLowerCase();
		this.shown = [];
		for (const [index, label] of (this.choice?.options ?? []).entries()) {
			const item: ISettingsItem | undefined = this.choice?.menu?.items?.[index];
			const candidate: string = `${label} ${item?.value ?? ""} ${item?.keywords ?? ""}`.toLowerCase();
			if (candidate.includes(query)) {
				this.shown.push(index);
			}
		}

		this.index = selected === undefined ? 0 : Math.max(0, this.shown.indexOf(selected));
		this.detailView.scrollTo(0);
		this.draw();
	}

	/**
	 * 预测文本换行占用的终端行数，测量时遵循当前终端的字符宽度规则
	 * @param text 已清理的页面提示或选项详情
	 */
	private wrappedHeight(text: string): number {
		const widthMethod: RenderContext["widthMethod"] = this.view.ctx.widthMethod;
		let height: number = 0;
		for (const line of text.split("\n")) {
			height += Math.max(1, Math.ceil(measureEditText(line, { widthMethod }) / this.width));
		}

		return text === "" ? 0 : height;
	}

	/** 绘制导航、选中项目详情和与当前页面对应的按键提示 */
	private draw(): void {
		const choice: ITerminalChoice | undefined = this.choice;
		const menu: ISettingsScreen | undefined = choice?.menu;
		const index: number | undefined = this.selected;
		const selectedItem: ISettingsItem | undefined = index === undefined ? undefined : menu?.items?.[index];
		const detail: string = safeTerminalText(selectedItem?.detail ?? "");
		const editing: boolean = this.editing;
		const hasNotice: boolean = (menu?.notice ?? "") !== "";
		const summaryRows: number = this.height < 8 ? 0
			: Math.min(3, this.wrappedHeight(safeTerminalText(choice?.text ?? "")));
		this.summary.visible = summaryRows > 0;
		this.filter.visible = menu?.filterable === true;
		this.filter.content = this.filtering ? `筛选  ${this.query}▏` : "按 / 筛选模型";
		this.filter.fg = this.filtering ? this.theme.accent : this.theme.muted;
		this.notice.visible = hasNotice;
		this.empty.visible = !editing && this.shown.length === 0;
		this.empty.content = this.filtering ? "没有匹配的模型" : "没有可选项";
		const noticeRows: number = hasNotice ? Math.min(2, this.wrappedHeight(safeTerminalText(menu?.notice ?? ""))) : 0;
		const overhead: number = 2 + summaryRows + (this.filter.visible ? 1 : 0) + noticeRows;
		const detailHeight: number = this.wrappedHeight(detail);
		const detailRows: number = Math.min(detailHeight, 7, Math.max(0, this.height - overhead - 3));
		this.detailView.visible = !editing && detailRows > 0;
		this.detailView.height = detailRows;
		this.detail.content = detail;
		this.pageSize = Math.max(1, Math.min(this.rows.length, this.height - overhead - detailRows));
		const first: number = Math.max(0, this.index - this.pageSize + 1);
		for (const [slot, row] of this.rows.entries()) {
			const itemIndex: number | undefined = this.shown[first + slot];
			const label: string | undefined = itemIndex === undefined ? undefined : choice?.options[itemIndex];
			row.visible = !editing && slot < this.pageSize && label !== undefined;
			if (row.visible && label !== undefined && itemIndex !== undefined) {
				const value: string = safeTerminalText(menu?.items?.[itemIndex]?.value ?? "");
				const suffix: string = value === "" ? "" : `  ·  ${value}`;
				const selected: boolean = first + slot === this.index;
				row.content = selected ? `› ${safeTerminalText(label)}${suffix}`
					: t`  ${bold(safeTerminalText(label))}${dim(suffix)}`;
				row.attributes = selected ? this.theme.selectionAttributes : 0;
				row.fg = selected ? this.theme.selectionText : this.theme.text;
				row.bg = selected ? this.theme.selection : this.theme.background;
			}
		}

		const back: string = menu?.back === true ? "返回" : "关闭";
		this.hint.content = editing ? `Enter 保存 · Esc ${back}`
			: `↑/↓ 选择 · Enter 确认 · Esc ${this.filtering ? "清除筛选" : back}` +
			(detailRows > 0 && detailHeight > detailRows ? " · Ctrl+PgUp/PgDn 查看详情" : "");
	}
}
