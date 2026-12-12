import {
	bold, BoxRenderable, fg, measureEditText, type MouseEvent, type RenderContext, StyledText, t, type TextChunk,
	TextRenderable, type WidthMethod,
} from "@opentui/core";

import type { ITerminalState } from "./controller.js";
import { terminalClick } from "./terminalClick.js";
import { displayDirectory, terminalVersion } from "./terminalPanels.js";
import { safeTerminalText } from "./terminalText.js";
import type { ITerminalTheme } from "./terminalTheme.js";

export type TWelcomeAction = "resume" | "permissions" | "help";

type TWelcomeField = "model" | "directory" | "git" | "scope" | "tools" | "gateway";

interface IWelcomeShortcut {
	/** 点击时委托给终端视图的本地操作 */
	readonly action: TWelcomeAction;
	/** 可在键盘上直接输入的命令或快捷键 */
	readonly key: string;
	/** 说明该操作打开什么 */
	readonly description: string;
}

interface IWelcomeRow {
	/** 覆盖整条入口的点击区域 */
	readonly root: BoxRenderable;
	/** 键位及宽屏可容纳的简短说明 */
	readonly label: TextRenderable;
	/** 入口命令和说明的布局依据 */
	readonly shortcut: IWelcomeShortcut;
}

interface IWelcomePair {
	/** 宽屏并排显示两项，窄屏改为纵向排列 */
	readonly root: BoxRenderable;
	/** 左侧或优先显示的字段 */
	readonly first: IWelcomeDetail;
	/** 有足够空间时并列的字段 */
	readonly second: IWelcomeDetail;
}

interface IWelcomeDetail {
	/** 保持字段标签和值对齐的一行 */
	readonly root: BoxRenderable;
	/** 只用纯文本显示来自工作区和配置的状态 */
	readonly value: TextRenderable;
	/** 最近一次绘制的值，用于合并相同的状态通知 */
	text: string;
}

// 字面中的实心块是 NANO AGENT 的笔画，细线是向右下一格错开的轮廓
const wordmark: readonly string[] = [
	"██   ██  ████  ██   ██  ████      ████   █████ ██████ ██   ██ ██████",
	"███  ██│██┌─██ ███  ██│██┌─██    ██┌─██ ██┌───┘██────┘███  ██│ └██──┘",
	"██ █ ██│██████│██ █ ██│██│ ██│   ██████│██│███ █████  ██ █ ██│  ██│",
	"██│ ███│██ ─██│██│ ███│██│ ██│   ██ ─██│██│ ██│██ ──┘ ██│ ███│  ██│",
	"██│  ██│██│ ██│██│  ██│ ████│┘   ██│ ██│ █████│██████ ██│  ██│  ██│",
	" └┘   └┘ └┘  └┘ └┘   └┘  └──┘     └┘  └┘  └───┘ └────┘ └┘   └┘   └┘",
];
const wordmarkColumns: number = 76;
const wordmarkRows: number = wordmark.length + 4;
const labelWidth: number = 8;
const pairGap: number = 3;
const actionGap: number = 3;
const graphemes: Intl.Segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const shortcuts: readonly IWelcomeShortcut[] = [
	{ action: "resume", key: "/resume", description: "Resume a session" },
	{ action: "permissions", key: "/permissions", description: "View write scope" },
	{ action: "help", key: "?", description: "Keyboard shortcuts" },
];

/**
 * 从工作区和配置状态取单行文本，避免控制字符改变布局
 * @param text 当前会话中用于欢迎页的值
 */
function singleLine(text: string): string {
	return safeTerminalText(text).replace(/[\n\t]/gu, " ");
}

/**
 * 用终端正文色绘制四角和轮廓，给实心笔画应用欢迎页配色
 * @param theme 当前终端派生的欢迎页色板
 */
function frameWordmark(theme: ITerminalTheme): StyledText {
	const letters: ReturnType<typeof fg> = fg(theme.welcomeFill);
	const borderGap: string = " ".repeat(wordmarkColumns - 8);
	const title: string = "Welcome to Nano Agent".padEnd(wordmarkColumns - 6);
	const caption: string = "Command-line Interface";
	const name: string = `Nano CLI Agent${terminalVersion}`.slice(0, wordmarkColumns - 7 - caption.length);
	const captionGap: string = " ".repeat(wordmarkColumns - 6 - name.length - caption.length);
	const chunks: TextChunk[] = t`┌───${borderGap}───┐\n│  ${bold(title)}  │\n`.chunks;
	for (const row of wordmark) {
		chunks.push({ __isChunk: true, text: "   " });
		for (const [span] of row.matchAll(/█+|[^█]+/gu)) {
			chunks.push(span.startsWith("█") ? letters(span) : { __isChunk: true, text: span });
		}

		chunks.push({ __isChunk: true, text: "\n" });
	}

	chunks.push(...t`│  ${fg(theme.muted)(name)}${captionGap}${caption}  │\n└───${borderGap}───┘`.chunks);
	return new StyledText(chunks);
}

/**
 * 按终端列宽省略路径中间，尽量保留盘符或根及可辨识的目录末尾
 * @param path 工作目录或已经用家目录缩写的路径
 * @param columns 可用显示列数
 * @param widthMethod 当前终端的 Unicode 宽度计算方式
 */
export function shortenTerminalPath(path: string, columns: number, widthMethod: WidthMethod): string {
	const text: string = singleLine(path);
	const metrics: Parameters<typeof measureEditText>[1] = { widthMethod };
	if (measureEditText(text, metrics) <= columns) {
		return text;
	}

	const ellipsis: string = "…";
	const remaining: number = columns - measureEditText(ellipsis, metrics);
	if (remaining < 0) {
		return "";
	}

	const segments: Intl.SegmentData[] = [...graphemes.segment(text)];
	const prefixLimit: number = Math.floor(remaining / 3);
	let prefixCount: number = 0;
	let prefixWidth: number = 0;
	for (const { segment } of segments) {
		const width: number = measureEditText(segment, metrics);
		if (prefixWidth + width > prefixLimit) {
			break;
		}

		prefixWidth += width;
		prefixCount++;
	}

	let suffixStart: number = text.length;
	let suffixWidth: number = 0;
	for (let index: number = segments.length - 1; index >= prefixCount; index--) {
		const part: Intl.SegmentData | undefined = segments[index];
		if (part === undefined) {
			break;
		}

		const width: number = measureEditText(part.segment, metrics);
		if (prefixWidth + suffixWidth + width > remaining) {
			break;
		}

		suffixWidth += width;
		suffixStart = part.index;
	}

	return `${text.slice(0, segments[prefixCount]?.index ?? text.length)}${ellipsis}${text.slice(suffixStart)}`;
}

/** 空会话显示 nca 字标、实际工作环境和可用的本地交互 */
export class TerminalWelcome {
	/** 可在外部切换显隐的原生布局 */
	public readonly root: BoxRenderable;
	private readonly identity: BoxRenderable;
	private readonly banner: TextRenderable;
	private readonly brand: TextRenderable;
	private readonly details: BoxRenderable;
	private readonly fields: Readonly<Record<TWelcomeField, IWelcomeDetail>>;
	private readonly pairs: readonly IWelcomePair[];
	private readonly actions: BoxRenderable;
	private readonly rows: IWelcomeRow[] = [];
	private readonly commandColor: ReturnType<typeof fg>;
	private detailRows: number = 4;
	private railWidth: number = 39;
	private primaryWidth: number = 39;
	private paired: boolean = false;
	private state: ITerminalState | undefined;

	/**
	 * 在会话区建立欢迎页，不抢占输入框的键盘焦点
	 * @param context 当前 OpenTUI 渲染上下文
	 * @param theme 宿主终端派生的色板
	 * @param onAction 可信用户点击本地入口时调用
	 */
	public constructor(context: RenderContext, theme: ITerminalTheme, onAction: (action: TWelcomeAction) => void) {
		this.root = new BoxRenderable(context, {
			id: "welcome", width: "100%", minHeight: 0, flexBasis: 0, flexGrow: 1, overflow: "hidden",
			flexDirection: "column", alignItems: "stretch", justifyContent: "flex-start",
		});
		this.identity = new BoxRenderable(context, { width: "100%", flexShrink: 0, flexDirection: "column" });
		this.banner = new TextRenderable(context, {
			id: "welcome-wordmark", content: frameWordmark(theme), fg: theme.text, width: wordmarkColumns,
			height: wordmarkRows, flexShrink: 0, wrapMode: "none", visible: false,
		});
		const name: ReturnType<typeof bold> = bold("Nano CLI Agent");
		const version: ReturnType<typeof fg> = fg(theme.muted);
		this.brand = new TextRenderable(context, {
			id: "welcome-brand", width: "100%", height: 1, flexShrink: 0, truncate: true, fg: theme.text,
			content: t`${fg(theme.accent)(bold(">_"))} ${name}${version(terminalVersion)}`,
		});
		this.identity.add(this.banner);
		this.identity.add(this.brand);
		this.details = new BoxRenderable(context, {
			width: "100%", flexShrink: 0, minWidth: 0, flexDirection: "column",
		});
		this.fields = {
			model: this.createField(context, theme, "Model"),
			directory: this.createField(context, theme, "Folder"),
			git: this.createField(context, theme, "Git"),
			scope: this.createField(context, theme, "Write"),
			tools: this.createField(context, theme, "Tools"),
			gateway: this.createField(context, theme, "Gateway"),
		};
		const pairKeys: readonly (readonly [TWelcomeField, TWelcomeField])[] = [
			["directory", "git"], ["model", "scope"], ["tools", "gateway"],
		];
		const pairs: IWelcomePair[] = [];
		for (const [left, right] of pairKeys) {
			const first: IWelcomeDetail = this.fields[left];
			const second: IWelcomeDetail = this.fields[right];
			const root: BoxRenderable = new BoxRenderable(context, {
				width: "100%", flexShrink: 0, flexDirection: "column", visible: false,
			});
			root.add(first.root);
			root.add(second.root);
			this.details.add(root);
			pairs.push({ root, first, second });
		}

		this.pairs = pairs;
		this.commandColor = fg(theme.accent);
		this.actions = new BoxRenderable(context, {
			width: "100%", flexShrink: 0, flexDirection: "row", columnGap: actionGap,
		});
		for (const shortcut of shortcuts) {
			const root: BoxRenderable = new BoxRenderable(context, {
				id: `welcome-${shortcut.action}`, height: 1, flexShrink: 0,
				onMouse: terminalClick(this.activate.bind(this, onAction, shortcut.action)),
			});
			const label: TextRenderable = new TextRenderable(context, {
				fg: theme.muted, width: "100%", height: 1, flexShrink: 0, truncate: true,
			});
			root.add(label);
			this.actions.add(root);
			this.rows.push({ root, label, shortcut });
		}

		this.root.add(this.identity);
		this.root.add(this.details);
		this.root.add(this.actions);
		this.root.onSizeChange = this.fitAllocatedSpace.bind(this);
	}

	/**
	 * 预先按公共内容宽度选取布局，之后以会话区实得尺寸为准
	 * @param width 外层视图分配的内容列数
	 * @param height 终端行数
	 */
	public resize(width: number, height: number): void {
		this.fit(width, height - 5);
	}

	/**
	 * 用控制器的快照刷新实际执行环境
	 * @param state 控制器最近提供的真实会话快照
	 */
	public update(state: ITerminalState): void {
		this.state = state;
		const model: string = singleLine(state.model);
		const withEffort: string = state.reasoningEffort === undefined ? model : `${model} · ${state.reasoningEffort}`;
		const head: string | undefined = state.gitWorkspace?.head;
		const git: string | undefined = state.gitWorkspace?.branch ?? (head === undefined
			? undefined : `detached ${head.slice(0, 7)}`);
		const gitValue: string | undefined = git !== undefined && this.detailRows >= 4 ? singleLine(git) : undefined;
		const baseRows: number = gitValue === undefined ? 2 : 3;
		const showTools: boolean = this.detailRows >= baseRows + 2;
		const compactScope: string = `${state.scope} · Tools ${state.executionAvailable ? "on" : "off"}`;
		const toolStatus: string = state.executionAvailable
			? this.paired ? "Files · patch · shell" : "available"
			: "unavailable";
		const showGateway: boolean = state.gatewayConfigured === true && this.paired
			&& this.detailRows >= baseRows + 3;
		const modelColumns: number = (this.paired ? this.primaryWidth : this.railWidth) - labelWidth;
		const directoryColumns: number = (this.paired && gitValue !== undefined ? this.primaryWidth : this.railWidth)
			- labelWidth;
		const widthMethod: WidthMethod = this.root.ctx.widthMethod;
		const modelText: string = measureEditText(withEffort, { widthMethod }) <= modelColumns ? withEffort : model;
		const directory: string = displayDirectory(state.workspaceRoot);
		this.setField("model", this.detailRows < 1 ? undefined : modelText);
		this.setField("directory", this.detailRows < 2
			? undefined : shortenTerminalPath(directory, directoryColumns, widthMethod));
		this.setField("git", gitValue);
		this.setField("scope", this.detailRows < 3 ? undefined : showTools ? state.scope : compactScope);
		this.setField("tools", showTools ? toolStatus : undefined);
		this.setField("gateway", showGateway ? "API key configured" : undefined);
		for (const { root, first, second } of this.pairs) {
			const parallel: boolean = this.paired && first.root.visible && second.root.visible;
			root.visible = first.root.visible || second.root.visible;
			root.flexDirection = parallel ? "row" : "column";
			root.columnGap = parallel ? pairGap : 0;
			first.root.width = parallel ? this.primaryWidth : "100%";
			second.root.width = parallel ? this.railWidth - this.primaryWidth - pairGap : "100%";
		}
	}

	/**
	 * 建立复用主题的单行字段，保证窗口缩小时清晰截断
	 * @param context 当前 OpenTUI 渲染上下文
	 * @param theme 终端色板
	 * @param label 左侧字段名称
	 */
	private createField(context: RenderContext, theme: ITerminalTheme, label: string): IWelcomeDetail {
		const root: BoxRenderable = new BoxRenderable(context, {
			width: "100%", height: 1, flexShrink: 0, flexDirection: "row", visible: false,
		});
		root.add(new TextRenderable(context, {
			content: label, fg: theme.muted, width: labelWidth, height: 1, flexShrink: 0,
		}));
		const value: TextRenderable = new TextRenderable(context, {
			fg: theme.text, height: 1, flexGrow: 1, flexBasis: 0, minWidth: 0, truncate: true,
		});
		root.add(value);
		return { root, value, text: "" };
	}

	/**
	 * 复用字段节点，空值不占用垂直空间
	 * @param key 要更新的欢迎页字段
	 * @param description 当前状态对应的显示文本
	 */
	private setField(key: TWelcomeField, description: string | undefined): void {
		const field: IWelcomeDetail = this.fields[key];
		const text: string = description ?? "";
		field.root.visible = description !== undefined;
		if (field.text !== text) {
			field.text = text;
			field.value.content = text;
		}
	}

	/** 帮助及命令菜单出现时按剩余会话区缩紧欢迎页 */
	private fitAllocatedSpace(): void {
		if (this.root.width > 0 && this.root.height > 0) {
			this.fit(this.root.width, this.root.height);
		}
	}

	/**
	 * 按终端网格调整留白，并保留可访问的本地入口
	 * @param width 会话区可用列数
	 * @param height 会话区可用行数
	 */
	private fit(width: number, height: number): void {
		const banner: boolean = width >= wordmarkColumns && height >= wordmarkRows + 7;
		const stackedActions: boolean = width < 26;
		const topMargin: number = height >= 9 ? 1 : 0;
		const sectionGap: number = height >= 9 ? 1 : 0;
		const actionRows: number = stackedActions ? this.rows.length : 1;
		const identityRows: number = banner ? wordmarkRows : 1;
		// 输入区和停靠面板占用的行由外层分配，欢迎区先为名称和真实操作预留空间
		const available: number = height - topMargin - identityRows - 2 * sectionGap - actionRows;
		this.railWidth = width;
		this.paired = width >= 64 && available >= this.pairs.length;
		this.primaryWidth = this.paired ? Math.floor(0.6 * width) : width;
		this.detailRows = this.paired ? 2 * this.pairs.length : available;
		this.root.paddingTop = topMargin;
		this.identity.marginBottom = sectionGap;
		this.details.marginBottom = sectionGap;
		this.banner.visible = banner;
		this.brand.visible = !banner;
		this.actions.flexDirection = stackedActions ? "column" : "row";
		this.fitActions(width);
		if (this.state !== undefined) {
			this.update(this.state);
		}
	}

	/**
	 * 在同一行展示可点击的实际命令
	 * @param width 内容列当前可用列数
	 */
	private fitActions(width: number): void {
		let fullWidth: number = actionGap * (this.rows.length - 1);
		for (const { shortcut } of this.rows) {
			fullWidth += shortcut.key.length + shortcut.description.length + 2;
		}

		for (const { root, label, shortcut } of this.rows) {
			const description: string = width >= fullWidth ? `  ${shortcut.description}`
				: shortcut.action === "help" && width >= 31 ? " Help" : "";
			root.width = Math.max(1, Math.min(width, shortcut.key.length + description.length));
			label.content = t`${this.commandColor(bold(shortcut.key))}${description}`;
		}
	}

	/**
	 * 用主键点击直接执行本地入口，避免继续传给对话或输入框
	 * @param onAction 用户操作的外层处理函数
	 * @param action 本行绑定的本地操作
	 * @param event OpenTUI 提供的鼠标事件
	 */
	private activate(onAction: (action: TWelcomeAction) => void, action: TWelcomeAction, event: MouseEvent): void {
		if (event.button === 0) {
			event.stopPropagation();
			onAction(action);
		}
	}
}
