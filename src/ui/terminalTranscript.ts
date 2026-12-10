// 对话行的提示符和底色移植自 OpenAI Codex CLI 的 history_cell/messages.rs
// 上游许可、版权及源码版本见 licenses/codex
import { stripVTControlCharacters } from "node:util";

import {
	BoxRenderable, type MouseEvent, type RenderContext, ScrollBoxRenderable, type StyledText, TextAttributes,
	TextRenderable,
} from "@opentui/core";

import type { ITerminalState, TTerminalMessage } from "./controller.js";
import type { ITerminalTheme } from "./terminalTheme.js";

interface IMessageRow {
	/** 该消息在会话区中的布局 */
	readonly root: BoxRenderable;
	/** 消息标题或工具状态 */
	readonly title: TextRenderable;
	/** 正文或工具展开后的参数与结果 */
	readonly body: TextRenderable;
	/** 这一行最近一次展示的数据 */
	message: TTerminalMessage;
}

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

/** 渲染并跟踪可滚动的对话与单独展开的工具记录 */
export class TerminalTranscript {
	/** 用于对话布局的滚动容器 */
	public readonly view: ScrollBoxRenderable;
	private readonly context: RenderContext;
	private readonly theme: ITerminalTheme;
	private readonly streamingRow: BoxRenderable;
	private readonly streaming: TextRenderable;
	private readonly working: TextRenderable;
	private readonly rows: Map<number, IMessageRow> = new Map<number, IMessageRow>();
	private readonly expanded: Set<number> = new Set<number>();
	private selected: number | undefined;
	private toolIds: number[] = [];
	private lastStream: string | undefined;

	/**
	 * 建立一个随内容变化保持位置的对话区
	 * @param context 承载本次会话的唯一渲染上下文
	 * @param theme 根据宿主终端色板计算的样式
	 * @param header 第一组历史行中显示的会话标题
	 */
	public constructor(context: RenderContext, theme: ITerminalTheme, header: StyledText) {
		this.context = context;
		this.theme = theme;
		this.view = new ScrollBoxRenderable(context, {
			id: "conversation", flexGrow: 1, flexBasis: 0, width: "100%",
			stickyScroll: true, stickyStart: "bottom",
			contentOptions: { flexDirection: "column" },
			scrollbarOptions: { visible: false },
		});
		this.view.add(new TextRenderable(context, {
			id: "session-header", content: header, fg: theme.text, wrapMode: "word", flexShrink: 0,
			width: "100%", marginBottom: 1,
		}));
		this.streamingRow = new BoxRenderable(context, {
			width: "100%", flexShrink: 0, flexDirection: "row", marginBottom: 1, visible: false,
		});
		this.streamingRow.add(new TextRenderable(context, {
			content: "• ", fg: theme.muted, width: 2, flexShrink: 0, height: 1,
		}));
		this.streaming = new TextRenderable(context, {
			id: "streaming", fg: theme.text, wrapMode: "word", flexGrow: 1, flexBasis: 0, minWidth: 0,
		});
		this.streamingRow.add(this.streaming);
		this.working = new TextRenderable(context, {
			content: "• Working", fg: theme.muted, flexShrink: 0, height: 1, visible: false,
		});
		this.view.add(this.streamingRow);
		this.view.add(this.working);
	}

	/**
	 * 逐行更新变化的记录，保留历史行和阅读位置
	 * @param state 控制器当前提供的对话状态
	 */
	public update(state: ITerminalState): void {
		const messages: readonly TTerminalMessage[] = [...state.messages, ...state.liveTools];
		const current: Set<number> = new Set<number>();
		const toolIds: number[] = [];
		for (const [index, message] of messages.entries()) {
			current.add(message.id);
			if (message.role === "tool") {
				toolIds.push(message.id);
			}

			const existing: IMessageRow | undefined = this.rows.get(message.id);
			if (existing === undefined) {
				const row: IMessageRow = this.createRow(message);
				this.rows.set(message.id, row);
				this.view.add(row.root, index + 1);
				this.updateRow(row);
			} else if (existing.message !== message) {
				existing.message = message;
				this.updateRow(existing);
			}
		}

		for (const [id, row] of this.rows) {
			if (!current.has(id)) {
				this.rows.delete(id);
				this.expanded.delete(id);
				row.root.destroyRecursively();
			}
		}

		this.toolIds = toolIds;
		if (this.selected === undefined || !toolIds.includes(this.selected)) {
			this.select(toolIds.at(-1));
		}

		if (state.streamingText !== this.lastStream) {
			this.lastStream = state.streamingText;
			this.streaming.content = safeTerminalText(state.streamingText ?? "");
			this.streamingRow.visible = state.streamingText !== undefined && state.streamingText !== "";
		}

		this.working.visible = state.streamingText === "" && state.liveTools.length === 0;
	}

	/**
	 * 选择相邻的工具记录并滚动到其标题
	 * @param direction 负值选择前一项，正值选择后一项
	 */
	public selectTool(direction: -1 | 1): void {
		const position: number = this.selected === undefined ? -1 : this.toolIds.indexOf(this.selected);
		const selected: number | undefined = this.toolIds[Math.max(
			0, Math.min(position + direction, this.toolIds.length - 1),
		)];
		this.select(selected);
		const row: IMessageRow | undefined = selected === undefined ? undefined : this.rows.get(selected);
		if (row !== undefined) {
			this.view.scrollChildIntoView(row.title);
		}
	}

	/** 展开或折叠键盘当前选中的工具 */
	public toggleSelected(): void {
		if (this.selected !== undefined) {
			this.toggle(this.selected);
		}
	}

	/**
	 * 选中对应工具并刷新旧高亮和新高亮
	 * @param id 新的工具记录编号
	 */
	private select(id: number | undefined): void {
		if (id === this.selected) {
			return;
		}

		const previous: number | undefined = this.selected;
		this.selected = id;
		this.updateTool(previous);
		this.updateTool(id);
	}

	/**
	 * 切换详情显隐并保持标题留在可见区
	 * @param id 要展开或折叠的工具编号
	 */
	private toggle(id: number): void {
		const row: IMessageRow | undefined = this.rows.get(id);
		if (row === undefined || row.message.role !== "tool") {
			return;
		}

		this.select(id);
		this.view.scrollChildIntoView(row.title, { align: "nearest" });
		if (!this.expanded.delete(id)) {
			this.expanded.add(id);
		}

		this.updateRow(row);
	}

	/**
	 * 创建稳定的标题和正文节点，点击工具标题只切换显示
	 * @param message 当前行的初始记录
	 */
	private createRow(message: TTerminalMessage): IMessageRow {
		/**
		 * 对真实鼠标点击展开对应的工具记录
		 * @param event 当前的鼠标事件
		 */
		const click: (event: MouseEvent) => void = (event: MouseEvent): void => {
			if (event.button === 0) {
				event.stopPropagation();
				this.toggle(message.id);
			}
		};

		const tool: boolean = message.role === "tool";
		const user: boolean = message.role === "user";
		const root: BoxRenderable = new BoxRenderable(this.context, {
			id: `conversation-${String(message.id)}`, width: "100%", flexDirection: tool ? "column" : "row",
			flexShrink: 0, marginBottom: 1,
			...(user ? { backgroundColor: this.theme.prompt, paddingY: 1, paddingRight: 1 } : {}),
		});
		const title: TextRenderable = new TextRenderable(this.context, {
			attributes: TextAttributes.BOLD, wrapMode: "word", flexShrink: 0,
			...(tool ? { width: "100%", onMouseDown: click } : { width: 2, height: 1 }),
		});
		const body: TextRenderable = new TextRenderable(this.context, {
			wrapMode: "word", fg: user ? this.theme.promptText : this.theme.text,
			...(tool ? { width: "100%", flexShrink: 0, marginLeft: 2 } : { flexGrow: 1, flexBasis: 0, minWidth: 0 }),
		});
		root.add(title);
		root.add(body);
		return { root, title, body, message };
	}

	/**
	 * 更新对应工具的标题和详情
	 * @param id 要重绘的记录编号
	 */
	private updateTool(id: number | undefined): void {
		const row: IMessageRow | undefined = id === undefined ? undefined : this.rows.get(id);
		if (row !== undefined) {
			this.updateRow(row);
		}
	}

	/**
	 * 将消息内容写入节点，详细工具输出仅在展开时展示
	 * @param row 已有消息节点及其当前记录
	 */
	private updateRow(row: IMessageRow): void {
		const { message }: IMessageRow = row;
		if (message.role === "tool") {
			const expanded: boolean = this.expanded.has(message.id);
			const selected: boolean = this.selected === message.id;
			row.title.fg = message.status === "失败" ? this.theme.error : selected ? this.theme.accent : this.theme.muted;
			row.title.content = `${expanded ? "↳" : "•"} ${safeTerminalText(message.name)} · ${message.status}`;
			row.body.visible = expanded;
			if (expanded) {
				const detail: string = message.detail === undefined
					? "" : `\n${message.detail.label}\n${safeTerminalText(message.detail.content)}`;
				row.body.content = `输入\n${safeTerminalText(message.input)}${detail}`;
			}

			return;
		}

		row.title.fg = message.role === "error" ? this.theme.error
			: message.role === "user" ? this.theme.promptText : this.theme.muted;
		row.title.content = message.role === "user" ? "› " : "• ";
		row.body.visible = true;
		row.body.content = safeTerminalText(message.content);
	}
}
