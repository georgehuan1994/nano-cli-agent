// 启动标题和快捷键面板移植自 OpenAI Codex CLI，命令取自 nca 的交互入口
// 上游许可、版权及源码版本见 licenses/codex
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, relative, sep } from "node:path";

import {
	bold, BoxRenderable, dim, type KeyEvent, type RenderContext, ScrollBoxRenderable, type StyledText, t, TextRenderable,
} from "@opentui/core";

import type { ISessionSummary } from "../agent/sessions/store.js";
import type { ITerminalState } from "./controller.js";
import { commandNames, terminalCommands } from "./terminalCommands.js";
import { type INavigationRow, TerminalNavigationRows } from "./terminalNavigation.js";
import { safeTerminalText } from "./terminalText.js";
import type { ITerminalTheme } from "./terminalTheme.js";

export type TGuidePage = "help" | "status";
const versionField: unknown = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
export const terminalVersion: string = versionField instanceof Object && "version" in versionField
	&& typeof versionField.version === "string" ? ` (v${versionField.version})` : "";

/**
 * 使用终端原生路径分隔符将主目录缩写为 ~
 * @param workspace 当前会话真实的执行根
 */
export function displayDirectory(workspace: string): string {
	const withinHome: string = relative(homedir(), workspace);
	if (withinHome === "") {
		return "~";
	}

	const path: string = !isAbsolute(withinHome) && withinHome !== ".." && !withinHome.startsWith(`..${sep}`)
		? `~${sep}${withinHome}` : workspace;
	return safeTerminalText(path);
}

/** 生成对话时间线的单行标题 */
export function sessionHeader(): StyledText {
	return t`${bold(">_ Nano CLI Agent")}${dim(terminalVersion)}`;
}

/** 输入框上方共用的快捷键和状态面板 */
export class TerminalGuide {
	/** 可在短终端单独翻页的底部区域 */
	public readonly view: ScrollBoxRenderable;
	private readonly content: BoxRenderable;
	private readonly title: TextRenderable;
	private readonly columns: BoxRenderable;
	private readonly commands: TextRenderable;
	private readonly status: TextRenderable;
	private page: TGuidePage | undefined;
	private statusText: string = "";
	private rows: number = 0;
	private height: number = 0;

	/**
	 * 安装面板及与当前 nca 键位相符的快捷键
	 * @param context 主渲染上下文
	 * @param theme 终端实际色板派生出的样式
	 */
	public constructor(context: RenderContext, theme: ITerminalTheme) {
		this.view = new ScrollBoxRenderable(context, {
			width: "100%", flexShrink: 0, visible: false,
			rootOptions: { backgroundColor: theme.background },
			contentOptions: { flexDirection: "column", paddingY: 1 },
			scrollbarOptions: { visible: false },
		});
		this.content = new BoxRenderable(context, { width: "100%", flexDirection: "column", flexShrink: 0 });
		this.title = new TextRenderable(context, {
			width: "100%", flexShrink: 0, height: 2, fg: theme.text,
		});
		this.columns = new BoxRenderable(context, {
			width: "100%", flexShrink: 0, gap: 1,
		});
		const groups: readonly string[][] = [
			["Compose", "/ · ↑ / ↓  Find a command", "Tab        Complete command", "Enter      Send or run",
				"Shift+Enter  New line"],
			["Session", "Esc       Close panel or details", "Esc ×2    Interrupt (500 ms)",
				"Ctrl+C    Cancel turn / clear", "Ctrl+C ×2 Quit empty input (2 s)",
				"F6 / F7   Switch terminal or job"],
			[
				"Transcript", "PgUp / PgDn    Scroll", "Ctrl+End       Go to latest", "Alt+↑ / ↓      Select tool",
				"Alt+Enter      Toggle details", "Ctrl+O         Toggle turn tools", "F4             Read file links",
			],
		];
		for (const [heading, ...keys] of groups) {
			this.columns.add(new TextRenderable(context, {
				content: t`${bold(heading ?? "")}\n${keys.join("\n")}`,
				flexShrink: 0, wrapMode: "word", fg: theme.text,
			}));
		}

		const descriptions: string[] = [];
		for (const name of commandNames) {
			descriptions.push(`${name.padEnd(14)}${terminalCommands[name].description}`);
		}

		this.commands = new TextRenderable(context, {
			width: "100%", flexShrink: 0, wrapMode: "word", marginTop: 1, fg: theme.text,
			content: t`${bold("Commands")}\n${descriptions.join("\n")}`,
		});
		this.status = new TextRenderable(context, {
			width: "100%", flexShrink: 0, wrapMode: "word", fg: theme.muted,
		});
		this.content.add(this.title);
		this.content.add(this.columns);
		this.content.add(this.commands);
		this.content.add(this.status);
		this.view.add(this.content);
	}

	/**
	 * 在窄终端纵向排列快捷键列，留出输入和状态行
	 * @param width 终端当前列数
	 * @param height 分配给底部面板的行数
	 */
	public resize(width: number, height: number): void {
		this.columns.flexDirection = width >= 90 ? "row" : "column";
		this.columns.gap = width >= 90 ? 2 : 1;
		this.rows = width >= 90 ? 19 : 30;
		this.height = height;
		this.resizePanel();
	}

	/**
	 * 更新底部帮助或状态区域
	 * @param page 当前打开的区域，空值表示收起
	 * @param state 会话当前的模型和执行状态
	 * @param usage 已渲染的 token 用量
	 */
	public show(page: TGuidePage | undefined, state: ITerminalState, usage: string): void {
		this.view.visible = page !== undefined;
		if (this.page !== page) {
			this.page = page;
			this.title.content = t`${bold(page === "help" ? "Keyboard shortcuts" : "Session status")}`;
			this.columns.visible = page === "help";
			this.commands.visible = page === "help";
			this.status.visible = page === "status";
			this.resizePanel();
			this.view.scrollTo(0);
		}

		if (page === "status") {
			const details: string = safeTerminalText([
				`Model:       ${state.model}${state.reasoningEffort === undefined ? "" : ` (${state.reasoningEffort})`}`,
				`Directory:   ${state.workspaceRoot}`,
				...(state.sessionId === undefined ? [] : [
					`Session:     ${state.sessionId}${state.sessionReadOnly === true ? " (read-only)" : ""}`,
				]),
				`AGENTS.md:   ${state.projectInstructions}`,
				`Permissions: ${state.scope}${state.executionAvailable ? "" : " (local execution unavailable)"}`,
				`Context:     ${state.contextWindow === undefined ? "not configured" : String(state.contextWindow)}`,
				...(state.searchAvailable === undefined ? [] : [
					`Web search:  ${state.searchAvailable ? "available" : "unavailable"}`,
				]),
				...(usage === "" ? [] : [usage]),
				...(state.permissionStatus === undefined ? [] : [state.permissionStatus]),
				...(state.sessionNotice === undefined ? [] : [state.sessionNotice]),
			].join("\n"));
			if (this.statusText !== details) {
				this.statusText = details;
				this.status.content = details;
			}
		}
	}

	/** 将面板限制在终端的一部分以便保留对话与输入 */
	private resizePanel(): void {
		this.view.height = Math.max(1, Math.min(this.page === "help" ? this.rows : 10, this.height));
	}
}

const sessionTimeFormat: Intl.DateTimeFormat = new Intl.DateTimeFormat("zh-CN", {
	dateStyle: "short", timeStyle: "short", hourCycle: "h23",
});
const filterGraphemes: Intl.Segmenter = new Intl.Segmenter("zh-CN", { granularity: "grapheme" });

/**
 * 整理现有会话的标题和分支，保证每项只占预留行
 * @param text 存储中保存的用户输入或分支名
 */
function sessionLabel(text: string): string {
	return safeTerminalText(text).replace(/\s+/gu, " ").trim();
}

/**
 * 将日志时间换算成本地终端时间
 * @param updatedAt 会话最后一个事件的 ISO 时间
 */
function sessionTime(updatedAt: string): string {
	const value: number = Date.parse(updatedAt);
	return Number.isFinite(value) ? sessionTimeFormat.format(value) : "时间未知";
}

/** 在当前终端中按最近活动逐页浏览执行根的会话 */
export class TerminalSessionPicker {
	/** 输入区上方独占导航键的会话列表 */
	public readonly view: BoxRenderable;
	private readonly theme: ITerminalTheme;
	private readonly rows: TerminalNavigationRows;
	private readonly filter: TextRenderable;
	private readonly empty: TextRenderable;
	private readonly details: TextRenderable;
	private readonly notice: TextRenderable;
	private readonly hint: TextRenderable;
	private source: readonly ISessionSummary[] = [];
	private items: readonly ISessionSummary[] = [];
	private archived: boolean = false;
	private filtering: boolean = false;
	private query: string = "";
	private index: number = 0;
	private pageSize: number = 1;
	private height: number = 0;
	private columns: number = 0;
	private currentId: string | undefined;
	private suspended: boolean = false;

	/**
	 * 建立按可见行复用的选择面板
	 * @param context 当前终端渲染上下文
	 * @param theme 当前终端的语义色板
	 * @param activate 从当前窗口按确切 ID 恢复会话
	 */
	public constructor(context: RenderContext, theme: ITerminalTheme, activate: (id: string) => void) {
		this.theme = theme;
		this.view = new BoxRenderable(context, {
			id: "session-picker", width: "100%", flexDirection: "column", flexShrink: 0, visible: false,
			backgroundColor: theme.background,
		});
		this.view.add(new TextRenderable(context, {
			content: t`${bold("恢复当前目录的会话")}`, fg: theme.text, height: 1, flexShrink: 0,
		}));
		this.filter = new TextRenderable(context, {
			fg: theme.text, width: "100%", height: 1, flexShrink: 0, truncate: true,
		});
		this.view.add(this.filter);
		this.rows = new TerminalNavigationRows(context, theme, activate, this.move.bind(this));
		this.view.add(this.rows.view);

		this.empty = new TextRenderable(context, {
			content: "当前目录暂无可恢复的会话", fg: theme.muted, width: "100%", height: 1, flexShrink: 0,
		});
		this.details = new TextRenderable(context, {
			fg: theme.muted, width: "100%", height: 1, flexShrink: 0, truncate: true,
		});
		this.notice = new TextRenderable(context, {
			fg: theme.text, width: "100%", maxHeight: 2, flexShrink: 0, wrapMode: "word", visible: false,
		});
		this.hint = new TextRenderable(context, {
			fg: theme.muted, width: "100%", height: 1, flexShrink: 0, truncate: true,
		});
		this.view.add(this.empty);
		this.view.add(this.details);
		this.view.add(this.notice);
		this.view.add(this.hint);
	}

	/** 取得用户当前选中的确切会话 */
	public get selected(): ISessionSummary | undefined {
		return this.items[this.index];
	}

	/**
	 * 在短终端保留对话空间，选择项个数随行高调整
	 * @param height 分配给会话选择器的行数
	 * @param columns 可显示的终端列数
	 */
	public resize(height: number, columns: number): void {
		if (this.height !== height || this.columns !== columns) {
			this.height = height;
			this.columns = columns;
			this.draw();
		}
	}

	/**
	 * 显示控制器按最近活动排序的会话列表
	 * @param items 未提供列表时隐藏选择面板
	 * @param notice 当前选择器需要展示的恢复提醒
	 * @param currentId 当前运行时已打开的会话
	 * @param suspended 是否因临时审批隐藏，返回后恢复筛选与候选
	 */
	public show(items: readonly ISessionSummary[] | undefined, notice: string | undefined,
		currentId?: string, suspended: boolean = false): void {
		const hidden: boolean = !this.view.visible;
		const reopening: boolean = hidden && !this.suspended;
		this.suspended = suspended && !reopening;
		this.view.visible = items !== undefined;
		if (items === undefined) {
			this.rows.cancel();
			return;
		}

		const changed: boolean = hidden || this.notice.visible !== (notice !== undefined) ||
			currentId !== this.currentId;
		this.currentId = currentId;
		this.notice.visible = notice !== undefined;
		this.notice.content = notice === undefined ? "" : safeTerminalText(notice);
		if (reopening || items !== this.source) {
			const selected: string | undefined = this.selected?.id;
			if (reopening) {
				this.archived = false;
				this.filtering = false;
				this.query = "";
			}

			this.source = items;
			this.applyFilter(reopening ? undefined : selected, !reopening);
		} else if (changed) {
			this.draw();
		}
	}

	/**
	 * 处理标题编辑和归档视图切换，导航键继续由终端处理
	 * @param key 当前终端独占的按键
	 */
	public handleFilterKey(key: KeyEvent): boolean {
		if (key.ctrl || key.meta || key.option || key.super === true || key.hyper === true) {
			return false;
		}

		if (this.filtering) {
			if (key.name === "escape" || key.name === "return") {
				if (key.repeated === true) {
					return true;
				}

				this.filtering = false;
				this.draw();
			} else if (key.name === "backspace") {
				const segments: Intl.Segments = filterGraphemes.segment(this.query);
				const last: Intl.SegmentData | undefined = segments.containing(this.query.length - 1);
				this.query = this.query.slice(0, last?.index ?? 0);
				this.applyFilter(this.selected?.id);
			} else if (key.sequence !== "" && /^[^\p{Cc}\p{Cs}]+$/u.test(key.sequence)) {
				this.addFilterText(key.sequence);
			} else {
				return false;
			}

			return true;
		}

		if (key.repeated === true) {
			return false;
		}

		if (key.name === "/") {
			this.filtering = true;
			this.draw();
			return true;
		}

		if (key.name.toLowerCase() === "a") {
			this.archived = !this.archived;
			this.applyFilter();
			return true;
		}

		return false;
	}

	/**
	 * 在标题筛选时接收正常文本或粘贴内容
	 * @param text 终端交付的待筛选输入
	 */
	public addFilterText(text: string): boolean {
		if (!this.view.visible || !this.filtering) {
			return false;
		}

		const query: string = this.query + safeTerminalText(text).replace(/\s+/gu, " ");
		// 限制粘贴长度时保留完整组合字素
		const boundary: Intl.SegmentData | undefined = filterGraphemes.segment(query).containing(100);
		this.query = query.slice(0, boundary?.index);
		this.applyFilter(this.selected?.id);
		return true;
	}

	/**
	 * 在边界内移动已选会话
	 * @param direction 向更近或更早的会话移动
	 * @param page 为真时移动一屏，否则移动一项
	 */
	public move(direction: -1 | 1, page: boolean = false): void {
		const index: number = Math.max(0, Math.min(this.items.length - 1,
			this.index < 0 ? 0 : this.index + direction * (page ? this.pageSize : 1)));
		if (index !== this.index) {
			this.index = index;
			this.draw();
		}
	}

	/**
	 * 依据标题子串及归档状态重建列表
	 * @param selected 更新前需要保留的会话 ID
	 * @param refresh 后台刷新时禁止将原选择自动替换成另一项
	 */
	private applyFilter(selected?: string, refresh: boolean = false): void {
		const query: string = this.query.trim().toLowerCase();
		const archived: boolean = this.archived;
		/**
		 * 显示归档状态和标题都匹配的会话
		 * @param entry 可恢复会话的摘要
		 */
		function matches(entry: ISessionSummary): boolean {
			return (entry.archived === true) === archived && sessionLabel(entry.title).toLowerCase().includes(query);
		}

		/**
		 * 找到刷新前保持选中的会话
		 * @param entry 过滤后的会话候选
		 */
		function isSelected(entry: ISessionSummary): boolean {
			return entry.id === selected;
		}

		this.items = this.source.filter(matches);
		const found: number = this.items.findIndex(isSelected);
		this.index = refresh ? found : Math.max(0, found);
		this.draw();
	}

	/** 绘制可见窗口、时间和当前项的完整标识 */
	private draw(): void {
		const status: string = this.archived ? "已归档" : "未归档";
		this.filter.visible = this.archived || this.filtering || this.query !== "";
		this.filter.content = `${status} · 标题筛选 ${this.query === "" ? "全部" : this.query}${this.filtering ? "▏" : ""}`;
		this.filter.fg = this.filtering ? this.theme.text : this.theme.muted;
		const padding: number = 3 + Number(this.filter.visible) + (this.notice.visible ? 2 : 0);
		this.pageSize = this.rows.capacity(this.height - padding);
		const first: number = Math.max(0, Math.min(this.index - Math.floor(this.pageSize / 2),
			this.items.length - this.pageSize));
		const visible: INavigationRow[] = [];
		for (const [slot, entry] of this.items.slice(first, first + this.pageSize).entries()) {
			const flag: string = entry.incomplete ? "[未完成] " : "";
			const branch: string = entry.branch === undefined ? "无分支" : sessionLabel(entry.branch);
			visible.push({
				id: entry.id, selected: first + slot === this.index, current: entry.id === this.currentId,
				title: flag + sessionLabel(entry.title),
				detail: `${sessionTime(entry.updatedAt)} · ${branch} · #${sessionLabel(entry.id).slice(-7)}`,
			});
		}

		this.rows.show(visible, this.filtering);
		const selected: ISessionSummary | undefined = this.selected;
		this.empty.visible = this.items.length === 0;
		this.empty.content = this.query !== "" ? "没有匹配标题的会话"
			: this.archived ? "当前目录暂无归档会话" : "当前目录暂无可恢复的会话";
		this.details.visible = !this.empty.visible;
		this.details.content = selected === undefined ? "原会话已移出列表 · ↑/↓ 重新选择" : `ID ${safeTerminalText(selected.id)}`;
		const action: string = selected === undefined ? "" : `Enter 恢复${this.archived ? " · U 取消归档" : ""} · `;
		this.hint.content = this.filtering ? "Enter 完成筛选 · Esc 结束编辑"
			: this.columns < 62 ? `${action}${this.archived ? "A 返回" : "/ 筛选 · A 已归档"} · Esc`
				: `↑/↓ 选择 · ${action}/ 筛选 · A 切换归档 · Esc 返回`;
	}
}
