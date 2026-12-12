// 对话行的提示符和底色移植自 OpenAI Codex CLI 的 history_cell/messages.rs
// 上游许可、版权及源码版本见 licenses/codex
import { stripVTControlCharacters } from "node:util";

import {
	BoxRenderable, MarkdownRenderable, type MouseEvent, type Renderable, RenderableEvents, type RenderContext,
	ScrollBoxRenderable, type StyledText, SyntaxStyle, TextAttributes, TextRenderable,
} from "@opentui/core";

import type { ITerminalState, TTerminalMessage } from "./controller.js";
import type { ITerminalTheme } from "./terminalTheme.js";

interface IMessageRow {
	/** 该消息在会话区中的布局 */
	readonly root: BoxRenderable;
	/** 消息标题或工具状态 */
	readonly title: TextRenderable;
	/** 正文或工具展开后的参数与结果 */
	readonly body: TextRenderable | MarkdownRenderable;
	/** 这一行最近一次展示的数据 */
	message: TTerminalMessage;
	/** 是否展开工具的输入与输出 */
	expanded: boolean;
}

interface IToolGroup {
	/** 对话区中用于选择和展开这组工具的标题 */
	readonly title: TextRenderable;
	/** 是否显示组内各条工具记录 */
	expanded: boolean;
	/** 连续成功的只读工具记录数 */
	count: number;
	/** 组中最先出现的两个不同目标 */
	targets: string;
}

type TToolEntry = IMessageRow | IToolGroup;

/**
 * 只有结果已确认的只读工具可以归入一组
 * @param row 会话中当前位置的行
 */
function canGroup(row: IMessageRow | undefined): boolean {
	return row?.message.role === "tool" && row.message.readOnly === true && row.message.status === "已完成";
}

/**
 * 检查工具条目是否已经展开
 * @param entry 组标题或独立工具记录
 */
function hasOpenDetails(entry: TToolEntry): boolean {
	return entry.expanded;
}

/**
 * 检查本轮是否有正在等待工具结果的调用
 * @param message 当前活动轮次中的工具记录
 */
function isCalling(message: TTerminalMessage): boolean {
	return message.role === "tool" && message.status === "执行中";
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
	/** 对话区与其外侧的回到底部入口 */
	public readonly root: BoxRenderable;
	/** 用于对话布局的滚动容器 */
	public readonly view: ScrollBoxRenderable;
	private readonly context: RenderContext;
	private readonly theme: ITerminalTheme;
	private readonly markdownStyle: SyntaxStyle;
	private readonly bottomLink: TextRenderable;
	private readonly streamingRow: BoxRenderable;
	private readonly streaming: MarkdownRenderable;
	private readonly working: TextRenderable;
	private readonly rows: Map<number, IMessageRow> = new Map<number, IMessageRow>();
	private readonly groups: Map<number, IToolGroup> = new Map<number, IToolGroup>();
	private groupByRow: Map<IMessageRow, IToolGroup> = new Map<IMessageRow, IToolGroup>();
	private orderedRows: readonly IMessageRow[] = [];
	private selected: TToolEntry | undefined;
	private toolEntries: readonly TToolEntry[] = [];
	private lastStream: string | undefined;
	private lastMessages: readonly TTerminalMessage[] | undefined;
	private calling: boolean = false;

	/**
	 * 建立一个随内容变化保持位置的对话区
	 * @param context 承载本次会话的唯一渲染上下文
	 * @param theme 根据宿主终端色板计算的样式
	 * @param header 第一组历史行中显示的会话标题
	 */
	public constructor(context: RenderContext, theme: ITerminalTheme, header: StyledText) {
		this.context = context;
		this.theme = theme;
		this.root = new BoxRenderable(context, {
			width: "100%", flexDirection: "column", flexGrow: 1, flexBasis: 0, minHeight: 0,
		});
		this.markdownStyle = SyntaxStyle.fromStyles({
			default: { fg: theme.text },
			"markup.heading": { bold: true },
			"markup.raw": { fg: theme.accent },
			"markup.link": { fg: theme.accent, underline: true },
		}, context.nativeScene);
		this.root.once(RenderableEvents.DESTROYED, this.markdownStyle.destroy.bind(this.markdownStyle));
		this.view = new ScrollBoxRenderable(context, {
			id: "conversation", flexGrow: 1, flexBasis: 0, width: "100%", minHeight: 0,
			stickyScroll: true, stickyStart: "bottom",
			contentOptions: { flexDirection: "column" },
			scrollbarOptions: { visible: false },
		});
		this.view.add(new TextRenderable(context, {
			id: "session-header", content: header, fg: theme.text, wrapMode: "word", flexShrink: 0,
			width: "100%", marginBottom: 1,
		}));
		this.streamingRow = new BoxRenderable(context, {
			width: "100%", flexShrink: 0, flexDirection: "column", marginBottom: 1, visible: false,
		});
		this.streaming = new MarkdownRenderable(context, {
			id: "streaming", syntaxStyle: this.markdownStyle, fg: theme.text, streaming: true,
			width: "100%", flexShrink: 0, minWidth: 0,
		});
		this.streamingRow.add(this.streaming);
		this.working = new TextRenderable(context, {
			content: "• Working", fg: theme.muted, flexShrink: 0, height: 1, visible: false,
		});
		this.view.add(this.streamingRow);
		this.view.add(this.working);
		this.bottomLink = new TextRenderable(context, {
			id: "conversation-latest", content: "  ↓ 回到底部 · Ctrl+End", fg: theme.accent,
			height: 1, flexShrink: 0, visible: false, onMouseDown: this.clickBottomLink.bind(this),
		});
		this.root.add(this.view);
		this.root.add(this.bottomLink);
		const updateBottomLink: () => void = this.updateBottomLink.bind(this);
		this.view.verticalScrollBar.onChange = updateBottomLink;
		this.view.content.onSizeChange = updateBottomLink;
		this.view.viewport.onSizeChange = updateBottomLink;
	}

	/**
	 * 逐行更新变化的记录，保留历史行和阅读位置
	 * @param state 控制器当前提供的对话状态
	 */
	public update(state: ITerminalState): void {
		if (this.lastMessages !== state.messages) {
			const release: (() => void) | undefined = this.anchorReadingPosition(state.messages);
			this.lastMessages = state.messages;
			this.calling = state.messages.some(isCalling);
			this.updateRows(state.messages);
			if (release !== undefined) {
				this.view.afterLayout(release);
			}
		}

		if (state.streamingText !== this.lastStream) {
			this.lastStream = state.streamingText;
			this.streaming.content = safeTerminalText(state.streamingText ?? "");
			this.streamingRow.visible = state.streamingText !== undefined && state.streamingText !== "";
		}

		this.working.visible = state.streamingText === "" && !this.calling;
	}

	/**
	 * 历史命令补上退出码后可能多占一行，用户上滚时锚定仍可见的原记录
	 * @param messages 即将渲染的条目，清空会话或跟随底部时不加约束
	 */
	private anchorReadingPosition(messages: readonly TTerminalMessage[]): (() => void) | undefined {
		if (messages.length === 0 || !this.bottomLink.visible) {
			return undefined;
		}

		for (const [index, row] of this.orderedRows.entries()) {
			if (row.message === messages[index] && this.intersectsViewport(row.root)) {
				return this.view.anchor(row.root);
			}
		}

		return undefined;
	}

	/**
	 * 只在稳定条目发生变化时重新投影，逐 token 渲染不扫描历史行
	 * @param messages 已按首次出现顺序排列的对话
	 */
	private updateRows(messages: readonly TTerminalMessage[]): void {
		const current: Set<number> = new Set<number>();
		const ordered: IMessageRow[] = [];
		let rowsChanged: boolean = messages.length !== this.orderedRows.length;
		for (const [index, message] of messages.entries()) {
			current.add(message.id);
			let row: IMessageRow | undefined = this.rows.get(message.id);
			if (row === undefined) {
				row = this.createRow(message);
				this.rows.set(message.id, row);
				this.updateRow(row);
			} else if (row.message !== message) {
				row.message = message;
				this.updateRow(row);
				rowsChanged = true;
			}

			ordered.push(row);
			rowsChanged ||= row !== this.orderedRows[index];
		}

		for (const [id, row] of this.rows) {
			if (!current.has(id)) {
				this.rows.delete(id);
				row.root.destroyRecursively();
			}
		}

		// 模型常逐 token 更新正文，只有消息变化时才重排工具组
		if (rowsChanged) {
			this.orderedRows = ordered;
			this.updateGroups();
		}
	}

	/** 回到最新一行并重新跟随新增内容，已在底部时交回快捷键 */
	public scrollToBottom(): boolean {
		if (this.view.scrollTop >= this.view.scrollHeight - this.view.viewport.height) {
			return false;
		}

		this.view.scrollTo(Infinity);
		this.bottomLink.visible = false;
		return true;
	}

	/** 优先收起选中的详情，其次收起可见条目中仍展开的详情 */
	public closeDetails(): boolean {
		const selected: TToolEntry | undefined = this.selected;
		const group: IToolGroup | undefined = selected !== undefined && "message" in selected
			? this.groupByRow.get(selected) : undefined;
		const entry: TToolEntry | undefined = selected?.expanded === true
			? selected : group ?? this.toolEntries.filter(hasOpenDetails).at(-1);
		if (entry === undefined) {
			return false;
		}

		this.toggle(entry);
		return true;
	}

	/**
	 * 选择相邻的工具记录并滚动到其标题
	 * @param direction 负值选择前一项，正值选择后一项
	 */
	public selectTool(direction: -1 | 1): void {
		const position: number = this.selected === undefined ? -1 : this.toolEntries.indexOf(this.selected);
		const selected: TToolEntry | undefined = this.toolEntries[Math.max(
			0, Math.min(position + direction, this.toolEntries.length - 1),
		)];
		this.select(selected);
		if (selected !== undefined) {
			this.view.scrollChildIntoView(selected.title);
		}
	}

	/** 展开或折叠键盘当前选中的工具 */
	public toggleSelected(): void {
		if (this.selected !== undefined) {
			this.toggle(this.selected);
		}
	}

	/** 一次展开或收起最近一轮的工具详情，包括只读组内的每条记录 */
	public toggleLatestTurnDetails(): void {
		const tools: IMessageRow[] = [];
		for (const row of this.orderedRows) {
			if (row.message.role === "user") {
				tools.length = 0;
			} else if (row.message.role === "tool") {
				tools.push(row);
			}
		}

		if (tools.length === 0) {
			return;
		}

		const groups: Set<IToolGroup> = new Set();
		for (const tool of tools) {
			const group: IToolGroup | undefined = this.groupByRow.get(tool);
			if (group !== undefined) {
				groups.add(group);
			}
		}

		const expanded: boolean = !(tools.every(hasOpenDetails) && [...groups].every(hasOpenDetails));
		const anchor: Renderable | undefined = this.latestToggleAnchor(tools, expanded);
		const release: (() => void) | undefined = anchor === undefined ? undefined : this.view.anchor(anchor);
		for (const tool of tools) {
			tool.expanded = expanded;
			this.updateTool(tool);
		}

		for (const group of groups) {
			group.expanded = expanded;
			this.updateTool(group);
		}

		if (groups.size > 0) {
			this.updateGroups();
		}

		if (release !== undefined) {
			this.view.afterLayout(release);
		}
	}

	/**
	 * 优先保留视口内的选中标题，否则使用布局变化后仍存在的可见节点
	 * @param tools 本次切换详情的工具行
	 * @param expanded 是否正在展开详情
	 */
	private latestToggleAnchor(tools: readonly IMessageRow[], expanded: boolean): Renderable | undefined {
		const hidden: Set<Renderable> = new Set();
		if (!expanded) {
			for (const tool of tools) {
				if (this.groupByRow.has(tool)) {
					hidden.add(tool.root);
				}
			}
		}

		const selected: TToolEntry | undefined = this.selected;
		const group: IToolGroup | undefined = selected !== undefined && "message" in selected && hidden.has(selected.root)
			? this.groupByRow.get(selected) : undefined;
		const title: TextRenderable | undefined = group?.title ?? selected?.title;
		if (title !== undefined && this.intersectsViewport(title)) {
			return title;
		}

		for (const child of this.view.getChildren()) {
			if (!hidden.has(child) && this.intersectsViewport(child)) {
				return child;
			}
		}

		return group?.title;
	}

	/**
	 * 检查渲染节点是否和当前滚动视口相交
	 * @param node 仍属于对话区的行或标题
	 */
	private intersectsViewport(node: Renderable): boolean {
		const top: number = this.view.viewport.screenY;
		return node.visible && node.height > 0 && node.screenY < top + this.view.viewport.height
			&& node.screenY + node.height > top;
	}

	/**
	 * 选中对应工具并刷新旧高亮和新高亮
	 * @param entry 将接受键盘详情操作的标题
	 */
	private select(entry: TToolEntry | undefined): void {
		if (entry === this.selected) {
			return;
		}

		const previous: TToolEntry | undefined = this.selected;
		this.selected = entry;
		this.updateTool(previous);
		this.updateTool(entry);
	}

	/**
	 * 切换详情显隐并保持标题留在可见区
	 * @param entry 要展开或折叠的工具或只读组
	 */
	private toggle(entry: TToolEntry): void {
		this.select(entry);
		this.view.scrollChildIntoView(entry.title, { align: "nearest" });
		// 工具输出可比整个视口更长，先锚定标题再改变行高
		const release: () => void = this.view.anchor(entry.title);
		entry.expanded = !entry.expanded;
		this.updateTool(entry);
		if (!("message" in entry)) {
			this.updateGroups();
		}

		this.view.afterLayout(release);
	}

	/** 对连续的成功只读记录建立稳定组，并保留组内的独立详情 */
	private updateGroups(): void {
		const visibleTools: TToolEntry[] = [];
		const groupByRow: Map<IMessageRow, IToolGroup> = new Map<IMessageRow, IToolGroup>();
		const used: Set<number> = new Set<number>();
		const nodes: Renderable[] = [];
		let boundary: number = 0;
		let group: IToolGroup | undefined;
		for (const [index, row] of this.orderedRows.entries()) {
			if (index >= boundary) {
				boundary = index + 1;
				group = undefined;
				if (canGroup(row)) {
					while (canGroup(this.orderedRows[boundary])) {
						boundary++;
					}
				}

				if (boundary - index >= 2) {
					const id: number = row.message.id;
					group = this.getGroup(id, this.orderedRows.slice(index, boundary));
					used.add(id);
					nodes.push(group.title);
					visibleTools.push(group);
				}
			}

			nodes.push(row.root);
			if (group !== undefined) {
				groupByRow.set(row, group);
			}

			if (this.groupByRow.has(row) !== (group !== undefined)) {
				row.root.paddingLeft = group === undefined ? 0 : 2;
			}

			row.root.visible = group?.expanded ?? true;
			if (row.root.visible && row.message.role === "tool") {
				visibleTools.push(row);
			}
		}

		for (const [id, previous] of this.groups) {
			if (!used.has(id)) {
				this.groups.delete(id);
				previous.title.destroyRecursively();
			}
		}

		this.groupByRow = groupByRow;
		this.toolEntries = visibleTools;
		this.placeRows(nodes);
		if (this.selected === undefined || !visibleTools.includes(this.selected)) {
			const containing: IToolGroup | undefined = this.selected !== undefined && "message" in this.selected
				? groupByRow.get(this.selected) : undefined;
			this.select(containing ?? visibleTools.at(-1));
		}
	}

	/**
	 * 复用每组的标题节点，以便后续成功工具加入时保持选中和展开状态
	 * @param id 本组第一条工具的编号
	 * @param members 属于本组的连续工具记录
	 */
	private getGroup(id: number, members: readonly IMessageRow[]): IToolGroup {
		const current: IToolGroup | undefined = this.groups.get(id);
		const names: Set<string> = new Set();
		for (const { message } of members) {
			if (message.role === "tool" && message.target !== undefined && message.target !== "") {
				names.add(safeTerminalText(message.target));
				if (names.size === 2) {
					break;
				}
			}
		}

		const targets: string = names.size === 0 ? "" : ` · ${[...names].join("、")}`;
		if (current !== undefined) {
			if (current.count !== members.length || current.targets !== targets) {
				current.targets = targets;
				current.count = members.length;
				this.updateTool(current);
			}

			return current;
		}

		const group: IToolGroup = {
			title: new TextRenderable(this.context, {
				id: `conversation-group-${String(id)}`, width: "100%", flexShrink: 0, wrapMode: "word", marginBottom: 1,
				onMouseDown: this.clickGroup.bind(this, id),
			}),
			expanded: members.some(hasOpenDetails),
			count: members.length, targets,
		};
		this.groups.set(id, group);
		this.updateTool(group);
		return group;
	}

	/**
	 * 在标题与流式预览之间放置变动的行，继续使用未变动的节点
	 * @param nodes 对话消息和工具组标题的最新顺序
	 */
	private placeRows(nodes: readonly Renderable[]): void {
		const present: Renderable[] = [...this.view.getChildren()];
		for (const [index, node] of nodes.entries()) {
			const position: number = index + 1;
			const anchor: Renderable | undefined = present[position];
			if (node !== anchor) {
				this.view.insertBefore(node, anchor);
				const former: number = present.indexOf(node, position + 1);
				if (former !== -1) {
					present.splice(former, 1);
				}

				present.splice(position, 0, node);
			}
		}
	}

	/**
	 * 直接用鼠标展开一组只读工具
	 * @param id 组首工具记录编号
	 * @param event 当前鼠标事件
	 */
	private clickGroup(id: number, event: MouseEvent): void {
		const group: IToolGroup | undefined = this.groups.get(id);
		if (event.button === 0 && group !== undefined) {
			event.stopPropagation();
			this.toggle(group);
		}
	}

	/** 只有已经离开最新位置时显示快速回到最新消息的入口 */
	private updateBottomLink(): void {
		this.bottomLink.visible = this.view.scrollTop < this.view.scrollHeight - this.view.viewport.height;
	}

	/**
	 * 处理回到底部入口的直接点击
	 * @param event 当前鼠标事件
	 */
	private clickBottomLink(event: MouseEvent): void {
		if (event.button === 0) {
			event.stopPropagation();
			this.scrollToBottom();
		}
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
			const row: IMessageRow | undefined = this.rows.get(message.id);
			if (event.button === 0 && row !== undefined) {
				event.stopPropagation();
				this.toggle(row);
			}
		};

		const tool: boolean = message.role === "tool";
		const user: boolean = message.role === "user";
		const assistant: boolean = message.role === "assistant";
		const root: BoxRenderable = new BoxRenderable(this.context, {
			id: `conversation-${String(message.id)}`, width: "100%", flexDirection: tool || assistant ? "column" : "row",
			flexShrink: 0, marginBottom: 1,
			...(user ? { backgroundColor: this.theme.prompt, paddingX: 1 } : {}),
		});
		const title: TextRenderable = new TextRenderable(this.context, {
			attributes: TextAttributes.BOLD, wrapMode: "word", flexShrink: 0, visible: !assistant,
			...(tool ? { width: "100%", onMouseDown: click } : { width: 2, height: 1 }),
		});
		const body: TextRenderable | MarkdownRenderable = message.role === "assistant"
			? new MarkdownRenderable(this.context, {
					syntaxStyle: this.markdownStyle, fg: this.theme.text, width: "100%", flexShrink: 0, minWidth: 0,
				})
			: new TextRenderable(this.context, {
					wrapMode: "word", fg: user ? this.theme.promptText : this.theme.text,
					...(tool ? { flexShrink: 0, marginLeft: 2 } : { flexGrow: 1, flexBasis: 0, minWidth: 0 }),
				});
		root.add(title);
		root.add(body);
		return { root, title, body, message, expanded: false };
	}

	/**
	 * 刷新工具或工具组的标题和详情
	 * @param entry 要重绘的工具条目
	 */
	private updateTool(entry: TToolEntry | undefined): void {
		if (entry === undefined || entry.title.isDestroyed) {
			return;
		}

		if ("message" in entry) {
			this.updateRow(entry);
			return;
		}

		const selected: boolean = this.selected === entry;
		entry.title.attributes = TextAttributes.BOLD | (selected ? TextAttributes.UNDERLINE : 0);
		entry.title.fg = selected ? this.theme.accent : this.theme.muted;
		entry.title.content = `${entry.expanded ? "▾" : "▸"} ${String(entry.count)} 项只读操作${entry.targets}`;
	}

	/**
	 * 将消息内容写入节点，详细工具输出仅在展开时展示
	 * @param row 已有消息节点及其当前记录
	 */
	private updateRow(row: IMessageRow): void {
		const { message }: IMessageRow = row;
		if (message.role === "tool") {
			const expanded: boolean = row.expanded;
			const selected: boolean = this.selected === row;
			row.title.attributes = TextAttributes.BOLD | (selected ? TextAttributes.UNDERLINE : 0);
			const failed: boolean = ["失败", "超时", "无法启动", "已拒绝", "不可用", "未找到"].includes(message.status);
			row.title.fg = failed ? this.theme.error : selected ? this.theme.accent : this.theme.muted;
			const exit: string = message.exitCode === undefined ? "" : ` (退出码 ${String(message.exitCode)})`;
			const target: string = message.target === undefined || message.target === "" ? ""
				: ` · ${safeTerminalText(message.target)}`;
			const title: string = `${expanded ? "↳" : "•"} ${safeTerminalText(message.name)}`;
			row.title.content = `${title} · ${message.status}${exit}${target}`;
			row.body.visible = expanded;
			if (expanded) {
				const detail: string = message.detail === undefined
					? "" : `\n${message.detail.label}\n${safeTerminalText(message.detail.content)}`;
				const metadata: string = message.metadata === undefined || message.metadata === "" ? ""
					: `${safeTerminalText(message.metadata)}\n`;
				row.body.content = `${metadata}输入\n${safeTerminalText(message.input)}${detail}`;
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
