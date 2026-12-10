// 启动标题和快捷键面板移植自 OpenAI Codex CLI，命令取自 nca 的交互入口
// 上游许可、版权及源码版本见 licenses/codex
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, relative, sep } from "node:path";

import {
	bold, BoxRenderable, dim, type RenderContext, ScrollBoxRenderable, type StyledText, t, TextRenderable,
} from "@opentui/core";

import type { ITerminalState } from "./controller.js";
import type { ITerminalTheme } from "./terminalTheme.js";
import { safeTerminalText } from "./terminalTranscript.js";

/** 首页、帮助与命令菜单共用已实现的命令说明 */
export type TTerminalCommand = "/help" | "/status" | "/permissions" | "/home" | "/exit";
export const terminalCommands: Readonly<Record<TTerminalCommand, string>> = {
	"/help": "show keyboard shortcuts",
	"/status": "show current session configuration and token usage",
	"/permissions": "view or change what nca is allowed to do",
	"/home": "go to the start of the conversation",
	"/exit": "exit nca",
};

export type TGuidePage = "help" | "status";
const commandNames: readonly TTerminalCommand[] = Object.keys(terminalCommands) as TTerminalCommand[];
const versionField: unknown = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
const version: string = versionField instanceof Object && "version" in versionField
	&& typeof versionField.version === "string" ? ` (v${versionField.version})` : "";

/**
 * 判断编辑内容是否可补全为本地命令
 * @param input 当前草稿原文
 */
export function commandMatches(input: string): TTerminalCommand[] {
	if (!/^\/[a-z]*$/iu.test(input)) {
		return [];
	}

	const prefix: string = input.toLowerCase();
	/**
	 * 保留匹配当前前缀的命令
	 * @param name 命令的规范名称
	 */
	function matches(name: TTerminalCommand): boolean {
		return name.startsWith(prefix);
	}

	return commandNames.filter(matches);
}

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

/**
 * 生成位于对话第一行组的会话标题
 * @param workspace 当前会话真实的执行根
 */
export function sessionHeader(workspace: string): StyledText {
	return t`\n  ${bold(">_ Nano CLI Agent")}${dim(version)}\n     ${dim(displayDirectory(workspace))}`;
}

/** 输入框上方共用的快捷键和状态面板 */
export class TerminalGuide {
	/** 可在短终端单独翻页的底部区域 */
	public readonly view: ScrollBoxRenderable;
	private readonly content: BoxRenderable;
	private readonly title: TextRenderable;
	private readonly columns: BoxRenderable;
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
			rootOptions: { backgroundColor: theme.shortcuts },
			contentOptions: { flexDirection: "column", paddingX: 2, paddingY: 1 },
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
			["Compose", "/            Commands", "Shift+Enter  New line", "↑ / ↓        Input history"],
			["Session", "Enter   Send message", "Esc     Interrupt", "Ctrl+C  Quit", "F6 / F7  Switch terminal or job"],
			["Transcript", "PgUp / PgDn    Scroll", "Alt+↑ / Alt+↓  Select tool record", "Alt+Enter      Toggle details"],
		];
		for (const [heading, ...keys] of groups) {
			this.columns.add(new TextRenderable(context, {
				content: t`${bold(heading ?? "")}\n${keys.join("\n")}`,
				flexShrink: 0, wrapMode: "word", fg: theme.text,
			}));
		}

		this.status = new TextRenderable(context, {
			width: "100%", flexShrink: 0, wrapMode: "word", fg: theme.muted,
		});
		this.content.add(this.title);
		this.content.add(this.columns);
		this.content.add(this.status);
		this.view.add(this.content);
	}

	/**
	 * 在窄终端纵向排列快捷键列，留出输入和状态行
	 * @param width 终端当前列数
	 * @param height 终端当前行数
	 */
	public resize(width: number, height: number): void {
		this.columns.flexDirection = width >= 90 ? "row" : "column";
		this.columns.gap = width >= 90 ? 3 : 1;
		this.rows = width >= 90 ? 9 : 19;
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
			this.status.visible = page === "status";
			this.resizePanel();
			this.view.scrollTo(0);
		}

		if (page === "status") {
			const details: string = safeTerminalText([
				`Model:       ${state.model}${state.reasoningEffort === undefined ? "" : ` (${state.reasoningEffort})`}`,
				`Directory:   ${state.workspaceRoot}`,
				`Permissions: ${state.scope}${state.executionAvailable ? "" : " (local execution unavailable)"}`,
				`Context:     ${state.contextWindow === undefined ? "not configured" : String(state.contextWindow)}`,
				...(usage === "" ? [] : [usage]),
				...(state.permissionStatus === undefined ? [] : [state.permissionStatus]),
			].join("\n"));
			if (this.statusText !== details) {
				this.statusText = details;
				this.status.content = details;
			}
		}
	}

	/** 将面板限制在终端的一部分以便保留对话与输入 */
	private resizePanel(): void {
		this.view.height = Math.max(1, Math.min(this.page === "help" ? this.rows : 10, this.height - 7));
	}
}
