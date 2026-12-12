import { BoxRenderable, fg, type MouseEvent, type RenderContext, t, TextRenderable } from "@opentui/core";

import { terminalClick } from "./terminalClick.js";
import type { ITerminalTheme } from "./terminalTheme.js";

export interface INavigationRow {
	/** 点击、刷新和重排均使用同一会话 ID 或项目执行根 */
	readonly id: string;
	/** 已清理的单行标题 */
	readonly title: string;
	/** 可区分同名项的分支、时间或路径 */
	readonly detail: string;
	/** 当前已经打开的目标，仅移动候选时保持不变 */
	readonly current: boolean;
	/** 当前键盘候选 */
	readonly selected: boolean;
}

/** 为会话和项目列表复用两行布局与按身份确认的鼠标操作 */
export class TerminalNavigationRows {
	/** 只挂载可见窗口的导航行 */
	public readonly view: BoxRenderable;
	private readonly rows: TextRenderable[] = [];
	private changedAt: number = 0;
	private readonly theme: ITerminalTheme;
	private readonly activate: (id: string) => void;
	private readonly move: (direction: -1 | 1) => void;
	private items: readonly INavigationRow[] = [];

	/**
	 * 在列表内建立可回收的按键与鼠标目标
	 * @param context 当前渲染上下文
	 * @param theme 会话语义色板
	 * @param activate 激活经复核的会话或执行根
	 * @param move 将滚轮移动映射到列表导航
	 */
	public constructor(context: RenderContext, theme: ITerminalTheme, activate: (id: string) => void,
		move: (direction: -1 | 1) => void) {
		this.theme = theme;
		this.activate = activate;
		this.move = move;
		this.view = new BoxRenderable(context, {
			width: "100%", flexDirection: "column", flexShrink: 0, onMouseScroll: this.wheel.bind(this),
		});
		for (let slot: number = 0; slot < 8; slot++) {
			const row: TextRenderable = new TextRenderable(context, {
				height: 2, width: "100%", flexShrink: 0, wrapMode: "none", truncate: true, visible: false,
				onMouse: terminalClick(this.click.bind(this, slot), this.target.bind(this, slot)),
			});
			this.rows.push(row);
			this.view.add(row);
		}
	}

	/**
	 * 按可用高度限制可见目标数量
	 * @param height 给两行条目留下的终端行数
	 */
	public capacity(height: number): number {
		return Math.max(1, Math.min(this.rows.length, Math.floor(height / 2)));
	}

	/** 关闭面板、改变尺寸或丢失按下目标后撤销待确认点击 */
	public cancel(): void {
		this.items = [];
	}

	/**
	 * 渲染当前屏幕的可见行，当前对象标记与键盘选择分离
	 * @param items 可见窗口内按顺序排列的条目
	 * @param editing 筛选输入是否正在接收正文
	 */
	public show(items: readonly INavigationRow[], editing: boolean = false): void {
		this.items = items;
		this.changedAt = this.view.ctx.frameId;
		for (const [slot, row] of this.rows.entries()) {
			const item: INavigationRow | undefined = items[slot];
			row.visible = item !== undefined;
			if (item === undefined) {
				continue;
			}

			const active: boolean = item.selected && !editing;
			const quiet: boolean = item.selected && editing;
			const prefix: string = (item.selected ? "› " : "  ") + (item.current ? "[当前] " : "");
			row.fg = active ? this.theme.selectionText : quiet ? this.theme.quietText : this.theme.text;
			row.bg = active ? this.theme.selection : quiet ? this.theme.quiet : this.theme.background;
			row.attributes = active ? this.theme.selectionAttributes : 0;
			row.content = item.selected ? `${prefix}${item.title}\n  ${item.detail}`
				: t`${fg(item.current ? this.theme.accent : this.theme.text)(prefix + item.title)}\n  ${
					fg(this.theme.muted)(item.detail)}`;
		}
	}

	/**
	 * 确认复用位置的最新记录已显示，刷新或拖动期间不能激活新行
	 * @param slot 目标行在窗口中的位置
	 */
	private target(slot: number): INavigationRow | undefined {
		return this.view.ctx.frameId > this.changedAt ? this.items[slot] : undefined;
	}

	/**
	 * 仅同一已绘制项上的完整左键点击可打开目标
	 * @param slot 松开位置
	 * @param event 宿主交付的鼠标松开事件
	 */
	private click(slot: number, event: MouseEvent): void {
		const target: INavigationRow | undefined = this.target(slot);
		event.stopPropagation();
		if (target !== undefined && this.view.visible) {
			this.activate(target.id);
		}
	}

	/**
	 * 在当前列表内滚动候选，不触发切换
	 * @param event 宿主交付的滚轮事件
	 */
	private wheel(event: MouseEvent): void {
		if (event.scroll?.direction === "up" || event.scroll?.direction === "down") {
			event.stopPropagation();
			this.move(event.scroll.direction === "up" ? -1 : 1);
		}
	}
}
