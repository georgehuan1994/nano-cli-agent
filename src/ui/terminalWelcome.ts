import {
	bold, BoxRenderable, fg, type MouseEvent, type RenderContext, type StyledText, t, TextRenderable,
} from "@opentui/core";

import type { ITerminalState } from "./controller.js";
import { displayDirectory, terminalVersion } from "./terminalPanels.js";
import type { ITerminalTheme } from "./terminalTheme.js";
import { safeTerminalText } from "./terminalTranscript.js";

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
	/** 键位及首行点击提示 */
	readonly key: TextRenderable;
	/** 宽度不足时收起的入口说明 */
	readonly description: TextRenderable;
	/** 入口命令和说明的布局依据 */
	readonly shortcut: IWelcomeShortcut;
}

interface IWelcomeDetail {
	/** 保持字段标签和值对齐的一行 */
	readonly root: BoxRenderable;
	/** 只用纯文本显示来自工作区和配置的状态 */
	readonly value: TextRenderable;
	/** 最近一次绘制的值，用于合并相同的状态通知 */
	text: string;
}

const wordmark: string = [
	"███    ██   ▄██████   ▄██████▄",
	"████   ██  ▄██        ██    ██",
	"██ ▜█  ██  ██         ██▄▄▄▄██",
	"██  ▜█ ██  ██         ██▀▀▀▀██",
	"██   ████  ▀██        ██    ██",
	"██    ███   ▀██████   ██    ██",
].join("\n");
const identityWidth: number = 31;
const labelWidth: number = 8;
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

/** 空会话显示 nca 字标、实际工作环境和可用的本地交互 */
export class TerminalWelcome {
	/** 可在外部切换显隐的原生布局 */
	public readonly root: BoxRenderable;
	private readonly panel: BoxRenderable;
	private readonly main: BoxRenderable;
	private readonly identity: BoxRenderable;
	private readonly banner: TextRenderable;
	private readonly brand: TextRenderable;
	private readonly fullTitle: StyledText;
	private readonly compactTitle: StyledText;
	private readonly details: BoxRenderable;
	private readonly fields: Readonly<Record<TWelcomeField, IWelcomeDetail>>;
	private readonly actions: BoxRenderable;
	private readonly rows: IWelcomeRow[] = [];
	private detailRows: number = 4;
	private valueWidth: number = 24;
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
			flexDirection: "column", alignItems: "center", justifyContent: "center",
		});
		this.panel = new BoxRenderable(context, {
			id: "welcome-panel", width: 88, flexShrink: 0, flexDirection: "column",
			backgroundColor: theme.shortcuts, borderStyle: "rounded", border: true, borderColor: theme.muted,
			paddingX: 2, paddingY: 1,
		});
		this.main = new BoxRenderable(context, { width: "100%", flexShrink: 0, flexDirection: "column" });
		this.identity = new BoxRenderable(context, { width: "100%", flexShrink: 0, flexDirection: "column" });
		this.banner = new TextRenderable(context, {
			id: "welcome-wordmark", content: wordmark, fg: theme.accent, width: "100%", height: 6, flexShrink: 0,
			wrapMode: "none", visible: false,
		});
		const name: ReturnType<typeof bold> = bold("Nano CLI Agent");
		const version: ReturnType<typeof fg> = fg(theme.muted);
		this.fullTitle = t`${name}${version(terminalVersion)}`;
		this.compactTitle = t`${fg(theme.accent)(bold(">_"))} ${name}${version(terminalVersion)}`;
		this.brand = new TextRenderable(context, {
			id: "welcome-brand", width: "100%", height: 1, flexShrink: 0, truncate: true, fg: theme.text,
			content: this.compactTitle,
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
		for (const field of Object.values(this.fields)) {
			this.details.add(field.root);
		}

		this.main.add(this.identity);
		this.main.add(this.details);
		this.actions = new BoxRenderable(context, { width: "100%", flexShrink: 0, flexDirection: "row" });
		for (const shortcut of shortcuts) {
			const root: BoxRenderable = new BoxRenderable(context, {
				id: `welcome-${shortcut.action}`, height: 1, flexShrink: 0, flexDirection: "column",
				backgroundColor: theme.composer, paddingX: 1,
				onMouseDown: this.activate.bind(this, onAction, shortcut.action),
			});
			const key: TextRenderable = new TextRenderable(context, {
				content: t`${bold(shortcut.key)}`, fg: theme.accent, width: "100%", height: 1,
				flexShrink: 0, truncate: true,
			});
			const description: TextRenderable = new TextRenderable(context, {
				content: shortcut.description, fg: theme.text, width: "100%", height: 1, flexShrink: 0, truncate: true,
			});
			root.add(key);
			root.add(description);
			this.actions.add(root);
			this.rows.push({ root, key, description, shortcut });
		}

		this.panel.add(this.main);
		this.panel.add(this.actions);
		this.root.add(this.panel);
		this.root.onSizeChange = this.fitAllocatedSpace.bind(this);
	}

	/**
	 * 预先按终端尺寸选取布局，之后以会话区实得尺寸为准
	 * @param width 终端列数
	 * @param height 终端行数
	 */
	public resize(width: number, height: number): void {
		this.fit(width, height - 5);
	}

	/**
	 * 刷新执行根和已加载的 Git 状态，不触发文件、工具或网关请求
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
			? this.banner.visible ? "Files · patch · shell" : "available"
			: "unavailable";
		const showGateway: boolean = state.gatewayConfigured === true && this.banner.visible
			&& this.detailRows >= baseRows + 3;
		this.setField("model", this.detailRows < 1 ? undefined : withEffort.length <= this.valueWidth ? withEffort : model);
		this.setField("directory", this.detailRows < 2 ? undefined : singleLine(displayDirectory(state.workspaceRoot)));
		this.setField("git", gitValue);
		this.setField("scope", this.detailRows < 3 ? undefined : showTools ? state.scope : compactScope);
		this.setField("tools", showTools ? toolStatus : undefined);
		this.setField("gateway", showGateway ? "API key configured" : undefined);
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
		const panelWidth: number = Math.min(88, Math.max(1, width - (width >= 43 ? 4 : 2)));
		const framed: boolean = height >= 8 && panelWidth >= 29;
		const horizontalPadding: number = panelWidth >= 48 ? 2 : 1;
		const contentWidth: number = panelWidth - 2 * horizontalPadding - (framed ? 2 : 0);
		const wide: boolean = contentWidth >= 65 && height >= 12;
		const banner: boolean = wide || (contentWidth >= 40 && height >= 18);
		const labeledActions: boolean = contentWidth >= 66 && height >= 12;
		const stackedActions: boolean = contentWidth < 28;
		const actionHeight: number = stackedActions ? 3 : labeledActions ? 2 : 1;
		const paddingY: number = height >= (banner && !wide ? 22 : 15) ? 1 : 0;
		const topGap: number = !wide && height >= 12 ? 1 : 0;
		const bottomGap: number = height >= 11 ? 1 : 0;
		const detailsWidth: number = wide ? contentWidth - identityWidth - 3 : contentWidth;
		// 先为标题和入口保留行数，窄屏只在必要时减少元数据
		const fixedRows: number = (framed ? 2 : 0) + 2 * paddingY + (banner ? 7 : 1) + topGap
			+ bottomGap + actionHeight;
		this.detailRows = wide ? 6 : height - fixedRows;
		this.valueWidth = detailsWidth - labelWidth;
		this.root.justifyContent = this.detailRows >= 0 ? "center" : "flex-start";
		this.panel.width = panelWidth;
		this.panel.border = framed;
		this.panel.paddingX = horizontalPadding;
		this.panel.paddingY = paddingY;
		this.main.flexDirection = wide ? "row" : "column";
		this.main.columnGap = wide ? 3 : 0;
		this.main.rowGap = topGap;
		this.main.marginBottom = bottomGap;
		this.identity.width = wide ? identityWidth : "100%";
		this.banner.visible = banner;
		this.brand.content = banner ? this.fullTitle : this.compactTitle;
		this.details.width = Math.max(1, detailsWidth);
		this.actions.flexDirection = stackedActions ? "column" : "row";
		this.actions.columnGap = labeledActions ? 2 : 1;
		this.fitActions(contentWidth, labeledActions);
		if (this.state !== undefined) {
			this.update(this.state);
		}
	}

	/**
	 * 宽屏用双行按钮承载说明，窄屏保留可点击的命令键位
	 * @param width 面板内部可用列数
	 * @param labeled 是否能完整显示三个按钮的说明
	 */
	private fitActions(width: number, labeled: boolean): void {
		const buttonWidth: number = Math.floor((width - 4) / this.rows.length);
		for (const { root, key, description, shortcut } of this.rows) {
			const label: string = !labeled && shortcut.action === "help" && width >= 33 ? "? Help" : shortcut.key;
			root.width = Math.max(1, Math.min(width, labeled ? buttonWidth : label.length + 2));
			root.height = labeled ? 2 : 1;
			key.content = t`${bold(label)}${labeled ? "  ›" : ""}`;
			description.visible = labeled;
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
