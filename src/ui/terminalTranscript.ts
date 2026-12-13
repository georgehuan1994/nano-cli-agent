// 对话行的提示符和底色移植自 OpenAI Codex CLI 的 history_cell/messages.rs
// 上游许可、版权及源码版本见 licenses/codex

import {
	BoxRenderable, CliRenderer, fg, MarkdownRenderable, type MouseEvent, type Renderable, RenderableEvents,
	type RenderContext, ScrollBoxRenderable, StyledText, type SyntaxStyle, TextAttributes, TextBufferRenderable,
	TextRenderable,
} from "@opentui/core";

import type { ITerminalState, TTerminalMessage } from "./controller.js";
import { terminalClick } from "./terminalClick.js";
import {
	collectMarkdownFiles, markdownFilePath, terminalMarkdownOptions, terminalMarkdownStyle,
} from "./terminalMarkdown.js";
import { safeTerminalText } from "./terminalText.js";
import type { ITerminalTheme } from "./terminalTheme.js";
import { type IToolLayout, toolDetails, toolMarker, toolTitle } from "./terminalTools.js";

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
	/** 已排版的工具正文依赖项，焦点移动时只需更新标题 */
	details?: {
		/** 本次排版使用的不可变消息 */
		readonly message: TTerminalMessage;
		/** 上次排版时的宽度及展开状态 */
		readonly layout: IToolLayout;
	};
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

interface IReadingTarget {
	/** 消息、工具组或正在流式生成的内容 */
	readonly node: Renderable;
	/** 这条记录所属轮次的原始提问 */
	readonly prompt: IMessageRow | undefined;
}

interface IReadingAnchor {
	/** 视口上沿对应的原始正文块或工具行 */
	readonly node: Renderable;
	/** 定位块相对视口上沿的显示行差 */
	readonly offset: number;
	/** 第一次重排前的原文起始列，不能用后续折行的行首替换 */
	readonly source: number | undefined;
	/** 只在用户没有继续滚动时复用此位置 */
	readonly scrollTop: number;
}

/**
 * 在将要重排的消息内找到贴近视口上沿的正文块
 * @param node 一条消息或其中的 Markdown 子节点
 * @param top 视口上沿的屏幕行号
 */
function readingBlock(node: Renderable, top: number): TextBufferRenderable | undefined {
	if (node instanceof TextBufferRenderable) {
		return node;
	}

	for (const child of node.getChildren()) {
		if (child.visible && child.screenY + child.height > top) {
			const block: TextBufferRenderable | undefined = readingBlock(child, top);
			if (block !== undefined) {
				return block;
			}
		}
	}

	return undefined;
}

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

/** 渲染并跟踪可滚动的对话与单独展开的工具记录 */
export class TerminalTranscript {
	/** 对话区与其外侧的回到底部入口 */
	public readonly root: BoxRenderable;
	/** 用于对话布局的滚动容器 */
	public readonly view: ScrollBoxRenderable;
	private readonly context: RenderContext;
	private readonly theme: ITerminalTheme;
	private columns: number;
	private readonly markdownStyle: SyntaxStyle;
	private readonly openFile: ((path: string) => void) | undefined;
	private interactive: boolean = true;
	private browsing: boolean = false;
	private readonly bottomLink: TextRenderable;
	private readonly promptHeader: TextRenderable;
	private promptId: number | undefined;
	private following: boolean = true;
	private tailVisible: boolean = true;
	private newActivity: boolean = false;
	private bottomLabel: string = "";
	private readingRows: readonly IReadingTarget[] = [];
	private reading: IReadingTarget | undefined;
	private readingOffset: number = 0;
	private resizeAnchor: IReadingAnchor | undefined;
	private restored: IReadingAnchor | undefined;
	private linkVersion: number = 0;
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
	private workspaceRoot: string = "";

	/**
	 * 建立一个随内容变化保持位置的对话区
	 * @param context 承载本次会话的唯一渲染上下文
	 * @param theme 根据宿主终端色板计算的样式
	 * @param header 第一组历史行中显示的会话标题
	 * @param openFile 点击助手正文中的本地链接时请求只读预览
	 */
	public constructor(
		context: RenderContext, theme: ITerminalTheme, header: StyledText, openFile?: (path: string) => void,
	) {
		this.context = context;
		this.theme = theme;
		this.openFile = openFile;
		this.columns = context.width;
		this.root = new BoxRenderable(context, {
			width: "100%", flexDirection: "column", flexGrow: 1, flexBasis: 0, minHeight: 0,
		});
		this.markdownStyle = terminalMarkdownStyle(context, theme);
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
			id: "streaming", ...terminalMarkdownOptions(context, this.markdownStyle, theme), streaming: true,
			onMouse: terminalClick(this.clickFile.bind(this), this.fileIdentity.bind(this)),
			width: "100%", flexShrink: 0, minWidth: 0,
		});
		this.streamingRow.add(this.streaming);
		this.working = new TextRenderable(context, {
			content: "• Working", fg: theme.muted, flexShrink: 0, height: 1, visible: false,
		});
		this.view.add(this.streamingRow);
		this.view.add(this.working);
		this.promptHeader = new TextRenderable(context, {
			id: "conversation-prompt", fg: theme.promptText, bg: theme.prompt, selectable: false,
			width: "100%", height: 1, flexShrink: 0, truncate: true, wrapMode: "none", visible: false,
		});
		this.bottomLink = new TextRenderable(context, {
			id: "conversation-latest", fg: theme.accent, alignSelf: "center", selectable: false, wrapMode: "none",
			height: 1, flexShrink: 0, visible: false, truncate: true,
			onMouse: terminalClick(this.clickBottomLink.bind(this), this.linkIdentity.bind(this)),
		});
		this.root.add(this.promptHeader);
		this.root.add(this.view);
		this.root.add(this.bottomLink);
	}

	/** 仅在用户明确选中工具后显示操作提示 */
	public get browsingTools(): boolean {
		return this.browsing && this.selected !== undefined;
	}

	/** 按助手消息从新到旧列出可预览文件，同一条消息按正文顺序排列 */
	public fileLinks(): readonly string[] {
		const paths: Set<string> = new Set();
		if (this.streamingRow.visible) {
			collectMarkdownFiles(this.streaming, paths);
		}

		for (let index: number = this.orderedRows.length - 1; index >= 0; index--) {
			const row: IMessageRow | undefined = this.orderedRows[index];
			if (row?.message.role === "assistant") {
				collectMarkdownFiles(row.body, paths);
			}
		}

		return [...paths];
	}

	/** 记录完成绘制的阅读状态，和当前帧的可见范围保持一致 */
	public refreshReading(): void {
		if (this.hidden || this.view.viewport.height <= 0 || this.resizeAnchor !== undefined) {
			return;
		}

		if (this.restored?.scrollTop !== this.view.scrollTop) {
			this.restored = undefined;
		}

		const top: number = this.view.viewport.screenY;
		const end: number = top + this.view.viewport.height;
		const tail: Renderable | undefined = this.working.visible ? this.working
			: this.streamingRow.visible ? this.streamingRow : this.readingRows.at(-1)?.node;
		// 末条的底边距没有正文，最后一行可读时即撤下回底按钮
		this.following = this.view.scrollTop + this.view.viewport.height >= this.view.scrollHeight;
		this.tailVisible = this.following || tail === undefined || tail.screenY + tail.height <= end;
		if (this.tailVisible) {
			this.newActivity = false;
		}

		this.reading = this.firstVisible(top);
		this.readingOffset = (this.reading?.node.screenY ?? top) - top;
		const prompt: IMessageRow | undefined = this.reading?.prompt;
		// 一屏中已有更新的提问时，跟随模式不能把旧轮次的标题钉到最新答复上方
		const title: boolean = this.root.height >= 9 && prompt !== undefined &&
			(!this.following || prompt === this.readingRows.at(-1)?.prompt) &&
			prompt.root.screenY + prompt.root.height <= top;
		if (title && prompt?.message.role === "user" && this.promptId !== prompt.message.id) {
			this.promptId = prompt.message.id;
			this.promptHeader.content = ` › ${safeTerminalText(prompt.message.content).replace(/\s+/gu, " ").trim()}`;
		}

		if (this.promptHeader.visible !== title) {
			this.promptHeader.visible = title;
		}

		this.updateBottomLink();
	}

	/**
	 * 二分查找排版后的首条可读记录，流式输出期间不扫描全部历史
	 * @param top 当前视口上沿的屏幕行号
	 */
	private firstVisible(top: number): IReadingTarget | undefined {
		let start: number = 0;
		let end: number = this.readingRows.length;
		while (start < end) {
			const middle: number = Math.floor((start + end) / 2);
			const node: Renderable | undefined = this.readingRows[middle]?.node;
			if (node !== undefined && node.screenY + node.height <= top) {
				start = middle + 1;
			} else {
				end = middle;
			}
		}

		const first: IReadingTarget | undefined = this.readingRows[start];
		if (first === undefined && this.streamingRow.visible) {
			return { node: this.streamingRow, prompt: this.readingRows.at(-1)?.prompt };
		}

		return first;
	}

	/**
	 * 用实际栏宽直接生成首帧预览，缩放时按原文列偏移恢复阅读位置
	 * @param columns 终端扣除外边距后分给对话区的宽度
	 */
	public resize(columns: number): void {
		this.columns = columns;
		this.keepReading();
	}

	/** 窄屏预览只隐藏外层对话布局，原生滚动区此时不能建立新锚点 */
	private get hidden(): boolean {
		return !this.root.visible || this.root.parent?.visible === false;
	}

	/** 连续缩放时复用同一原文列，用户移动过视口后重新采样 */
	private readingAnchor(): IReadingAnchor | undefined {
		const scrollTop: number = this.view.scrollTop;
		const last: IReadingAnchor | undefined = this.restored;
		if (last !== undefined && last.scrollTop === scrollTop && !last.node.isDestroyed && last.node.visible) {
			return last;
		}

		const row: Renderable | undefined = this.reading?.node;
		if (this.following || row === undefined || row.isDestroyed) {
			return undefined;
		}

		const top: number = this.view.viewport.screenY;
		const block: TextBufferRenderable | undefined = readingBlock(row, top);
		const offset: number = block === undefined ? this.readingOffset : block.screenY - top;
		return { node: block ?? row, offset, scrollTop, source: block?.lineInfo.lineStartCols[-offset] };
	}

	/** 等待正文重新可见并完成布局，再定位到原来的文字或工具行 */
	private keepReading(): void {
		if (this.resizeAnchor !== undefined) {
			return;
		}

		const anchor: IReadingAnchor | undefined = this.readingAnchor();
		if (anchor === undefined) {
			return;
		}

		this.resizeAnchor = anchor;
		/** 缩放完成后以同一原文列定位，期间回底或切换会话即取消 */
		const restore: () => void = (): void => {
			if (this.resizeAnchor !== anchor) {
				return;
			}

			this.resizeAnchor = undefined;
			const { node, source, offset, scrollTop }: IReadingAnchor = anchor;
			// 扩到整段都能显示后再次缩小，原生贴底会自动跳到新的末行
			const limit: number = Math.max(0, this.view.scrollHeight - this.view.viewport.height);
			const autoFollow: boolean = this.following && this.view.scrollTop === limit;
			if (node.isDestroyed || !node.visible || (!autoFollow && this.view.scrollTop !== Math.min(limit, scrollTop))) {
				this.restored = undefined;
				return;
			}

			let target: number = offset;
			if (source !== undefined && node instanceof TextBufferRenderable) {
				for (const [line, column] of node.lineInfo.lineStartCols.entries()) {
					if (column > source) {
						break;
					}

					target = -line;
				}
			}

			this.view.scrollBy(node.screenY - this.view.viewport.screenY - target);
			this.restored = { ...anchor, scrollTop: this.view.scrollTop };
		};

		this.view.afterLayout(restore);
	}

	/**
	 * 面板抢占时保留定位，撤下强焦点并禁止点击背后的工具
	 * @param interactive 当前是否允许对话导航
	 */
	public setInteractive(interactive: boolean): void {
		if (interactive !== this.interactive) {
			this.linkVersion++;
			this.interactive = interactive;
			this.updateTool(this.selected);
			this.updateBottomLink();
		}
	}

	/** 恢复编辑区的提示，保留下次 Alt 操作的起点 */
	public leaveTools(): void {
		if (this.browsing) {
			this.browsing = false;
			this.updateTool(this.selected);
		}
	}

	/**
	 * 逐行更新变化的记录，保留历史行和阅读位置
	 * @param state 控制器当前提供的对话状态
	 */
	public update(state: ITerminalState): void {
		this.workspaceRoot = state.workspaceRoot;
		if (this.lastMessages !== state.messages) {
			const row: Renderable | undefined = this.reading?.node;
			let release: (() => void) | undefined;
			if (state.messages.length > 0 && !this.following && row !== undefined && !row.isDestroyed &&
				this.resizeAnchor === undefined) {
				if (this.hidden) {
					this.keepReading();
				} else {
					release = this.view.anchor(row);
				}
			}

			this.lastMessages = state.messages;
			this.calling = state.messages.some(isCalling);
			this.updateRows(state.messages);
			if (state.messages.length === 0 && state.streamingText === undefined) {
				this.linkVersion++;
				this.resizeAnchor = undefined;
				this.restored = undefined;
				this.reading = undefined;
				this.following = true;
				this.tailVisible = true;
				this.newActivity = false;
				this.promptId = undefined;
				this.promptHeader.visible = false;
				this.updateBottomLink();
			}

			if (release !== undefined) {
				this.view.afterLayout(release);
			}
		}

		if (state.streamingText !== this.lastStream) {
			if (!this.following && state.streamingText !== undefined && state.streamingText !== "") {
				this.newActivity = true;
			}

			this.lastStream = state.streamingText;
			this.streaming.content = safeTerminalText(state.streamingText ?? "");
			this.streamingRow.visible = state.streamingText !== undefined && state.streamingText !== "";
		}

		this.working.visible = state.streamingText === "" && !this.calling;
		if (this.newActivity) {
			this.updateBottomLink();
		}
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
				this.newActivity ||= !this.following;
				row = this.createRow(message);
				this.rows.set(message.id, row);
				this.updateRow(row);
			} else if (row.message !== message) {
				if (!this.following && message.role === "tool" && row.message.role === "tool" &&
					(message.status !== row.message.status || message.exitCode !== row.message.exitCode)) {
					this.newActivity = true;
				}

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
			if (ordered.length === 0) {
				this.leaveTools();
			}

			this.orderedRows = ordered;
			this.updateGroups();
		}
	}

	/** 回到最新一行并重新跟随新增内容，已在底部时交回快捷键 */
	public scrollToBottom(): boolean {
		if (this.view.scrollTop >= this.view.scrollHeight - this.view.viewport.height) {
			return false;
		}

		this.resizeAnchor = undefined;
		this.restored = undefined;
		this.following = true;
		this.tailVisible = true;
		this.newActivity = false;
		this.view.scrollTo(Infinity);
		this.updateBottomLink();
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
		this.browsing = true;
		const position: number = this.selected === undefined ? -1 : this.toolEntries.indexOf(this.selected);
		const selected: TToolEntry | undefined = this.toolEntries[Math.max(
			0, Math.min(position + direction, this.toolEntries.length - 1),
		)];
		this.select(selected);
		if (selected !== undefined) {
			this.updateTool(selected);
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
		this.browsing = true;
		this.select(entry);
		const atTail: boolean = this.following && this.intersectsViewport(entry.title);
		this.view.scrollChildIntoView(entry.title, { align: "nearest" });
		// 跟随时让底部附近的工具直接露出正文，离底阅读则保持原位
		const release: (() => void) | undefined = atTail ? undefined : this.view.anchor(entry.title);
		entry.expanded = !entry.expanded;
		this.updateTool(entry);
		if (!("message" in entry)) {
			this.updateGroups();
		}

		/** 过长的详情改从标题开始读，短详情继续贴底 */
		const reveal: () => void = (): void => {
			if (entry.expanded && !entry.title.isDestroyed && entry.title.screenY < this.view.viewport.screenY) {
				this.view.scrollChildIntoView(entry.title, { align: "start" });
			}
		};

		this.view.afterLayout(release ?? reveal);
	}

	/** 对连续的成功只读记录建立稳定组，并保留组内的独立详情 */
	private updateGroups(): void {
		const visibleTools: TToolEntry[] = [];
		const groupByRow: Map<IMessageRow, IToolGroup> = new Map<IMessageRow, IToolGroup>();
		const used: Set<number> = new Set<number>();
		const nodes: Renderable[] = [];
		const reading: IReadingTarget[] = [];
		let prompt: IMessageRow | undefined;
		let boundary: number = 0;
		let group: IToolGroup | undefined;
		for (const [index, row] of this.orderedRows.entries()) {
			if (row.message.role === "user") {
				prompt = row;
			}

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
					reading.push({ node: group.title, prompt });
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
			if (row.root.visible) {
				reading.push({ node: row.root, prompt });
			}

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
		this.readingRows = reading;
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
				names.add(safeTerminalText(message.target).replace(/[\n\t]/gu, " "));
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
				onMouse: terminalClick(this.clickGroup.bind(this, id)),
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
		if (this.interactive && event.button === 0 && group !== undefined) {
			event.stopPropagation();
			this.toggle(group);
		}
	}

	/** 只有已经离开最新位置时显示快速回到最新消息的入口 */
	private updateBottomLink(): void {
		const visible: boolean = this.interactive && !this.tailVisible;
		if (this.bottomLink.visible !== visible) {
			this.linkVersion++;
			this.bottomLink.visible = visible;
		}

		const label: string = ` ${this.newActivity ? "有新活动 · " : ""}↓ 回到底部 · Ctrl+End `;
		if (visible && label !== this.bottomLabel) {
			this.bottomLabel = label;
			this.bottomLink.content = label;
		}
	}

	/** 按下与松开之间隐藏过的回底控件不能接收旧点击 */
	private linkIdentity(): number {
		return this.linkVersion;
	}

	/**
	 * 读取最新已绘制帧上命中的链接，坐标包含折行、表格及宽字符的实际占位
	 * @param event 当前鼠标按下或释放事件
	 */
	private fileTarget(event: MouseEvent): string | undefined {
		if (!this.interactive || !(this.context instanceof CliRenderer)) {
			return undefined;
		}

		return this.context.getLinkAt(event.x, event.y) ?? undefined;
	}

	/**
	 * 流式更新、面板切换或重排后不得把旧按压应用到新链接
	 * @param event 当前鼠标按下或释放事件
	 */
	private fileIdentity(event: MouseEvent): string {
		return `${String(this.linkVersion)}:${this.fileTarget(event) ?? ""}`;
	}

	/**
	 * 只有项目文件候选交给工作区验证，外部 URL 不触发预览
	 * @param event 已通过同一位置按下与释放检查的事件
	 */
	private clickFile(event: MouseEvent): void {
		const target: string | undefined = this.fileTarget(event);
		const path: string | undefined = target === undefined ? undefined : markdownFilePath(target);
		if (path !== undefined && this.openFile !== undefined) {
			event.stopPropagation();
			this.openFile(path);
		}
	}

	/**
	 * 处理回到底部入口的直接点击
	 * @param event 当前鼠标事件
	 */
	private clickBottomLink(event: MouseEvent): void {
		if (this.interactive && this.bottomLink.visible && !this.tailVisible && event.button === 0) {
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
			if (this.interactive && event.button === 0 && row !== undefined) {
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
			attributes: tool ? 0 : TextAttributes.BOLD, wrapMode: "word", flexShrink: 0, visible: !assistant,
			...(tool ? { width: "100%", onMouse: terminalClick(click) } : { width: 2, height: 1 }),
		});
		const body: TextRenderable | MarkdownRenderable = message.role === "assistant"
			? new MarkdownRenderable(this.context, {
					...terminalMarkdownOptions(this.context, this.markdownStyle, this.theme),
					onMouse: terminalClick(this.clickFile.bind(this), this.fileIdentity.bind(this)),
					width: "100%", flexShrink: 0, minWidth: 0,
				})
			: new TextRenderable(this.context, {
					wrapMode: "word", fg: user ? this.theme.promptText : this.theme.text,
					...(tool ? { flexShrink: 0, width: "100%" } : { flexGrow: 1, flexBasis: 0, minWidth: 0 }),
				});
		root.add(title);
		root.add(body);
		const row: IMessageRow = { root, title, body, message, expanded: false };
		if (tool) {
			/** 仅宽度变化时重算文件预览的折行预算，避免展开造成的高度变化触发重排 */
			const resizeTool: () => void = (): void => {
				if (root.width !== row.details?.layout.columns && root.width > 0) {
					this.updateTool(row);
				}
			};

			root.onSizeChange = resizeTool;
		}

		return row;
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

		const selected: boolean = this.browsing && this.interactive && this.selected === entry;
		const summary: string = `${entry.expanded ? "▾" : "▸"} ${String(entry.count)} 项只读操作${entry.targets}`;
		entry.title.content = new StyledText([
			...toolMarker(selected, this.theme), fg(selected ? this.theme.text : this.theme.muted)(summary),
		]);
	}

	/**
	 * 将消息内容写入节点，详细工具输出仅在展开时展示
	 * @param row 已有消息节点及其当前记录
	 */
	private updateRow(row: IMessageRow): void {
		const { message }: IMessageRow = row;
		if (message.role === "tool") {
			const layout: IToolLayout = {
				root: this.workspaceRoot,
				columns: row.root.width > 0 ? row.root.width : this.columns,
				widthMethod: this.context.widthMethod, theme: this.theme, expanded: row.expanded,
				selected: this.browsing && this.interactive && this.selected === row,
			};
			row.title.content = toolTitle(message, layout);
			const previous: IToolLayout | undefined = row.details?.layout;
			if (row.details?.message === message && previous?.expanded === layout.expanded &&
				previous.columns === layout.columns && previous.root === layout.root) {
				return;
			}

			row.details = { message, layout };
			const details: StyledText | undefined = toolDetails(message, layout);
			row.body.visible = details !== undefined;
			if (details !== undefined && row.body instanceof TextRenderable) {
				row.body.content = details;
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
