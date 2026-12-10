// 底部输入、菜单与审批布局移植自 OpenAI Codex CLI，事件仍由 nca 控制器结算
// 上游许可、版权及源码版本见 licenses/codex
import {
	bold, BoxRenderable, type CliRenderer, type CliRendererErrorEvent, CliRenderEvents, createCliRenderer, dim, fg,
	type KeyEvent, type PasteEvent, type RenderContext, ScrollBoxRenderable, t, TextareaRenderable,
	TextAttributes, TextRenderable,
} from "@opentui/core";

import type { ITokenUsageInfo } from "../types.js";
import type { IApprovalView, TApprovalDecision } from "./approvals.js";
import type { ITerminalState, TerminalController } from "./controller.js";
import {
	commandMatches, commandNames, parseTerminalCommand, terminalCommands, type TTerminalAction, type TTerminalCommand,
} from "./terminalCommands.js";
import { TerminalPane } from "./terminalPane.js";
import {
	displayDirectory, sessionHeader, TerminalGuide, TerminalSessionPicker, type TGuidePage,
} from "./terminalPanels.js";
import { type ITerminalTheme, readTerminalTheme, terminalTheme } from "./terminalTheme.js";
import { safeTerminalText, TerminalTranscript } from "./terminalTranscript.js";
import { TerminalWelcome, type TWelcomeAction } from "./terminalWelcome.js";

/** 渲染器只持有交互所需的控制器接口 */
export type TTerminalController = Pick<TerminalController,
	"snapshot" | "subscribe" | "inputHistory" | "submit" | "cancelTurn" | "requestExit" |
	"decideApproval" | "attachTerminal" | "dismissSessionPicker"
>;

interface IApprovalChoice {
	/** 提交给控制器的授权决定 */
	readonly decision: TApprovalDecision;
	/** 用户看到的操作标签 */
	readonly label: string;
}

interface IApprovalRow {
	/** 固定宽度的选择标记和序号 */
	readonly marker: TextRenderable;
	/** 允许多行的授权说明 */
	readonly label: TextRenderable;
}

interface IDraft {
	/** 翻阅历史前保存的草稿 */
	text: string;
	/** 由原生编辑器管理的文档位置 */
	cursor: number;
}

const choices: readonly IApprovalChoice[] = [
	{ decision: "once", label: "Yes, proceed" },
	{ decision: "session", label: "Yes, and approve for this session" },
	{ decision: "deny", label: "No, and tell nca what to do differently (esc)" },
];
const defaultApprovalChoice: number = choices.length - 1;
const approvalHeadings: Readonly<Record<IApprovalView["request"]["action"]["kind"], string>> = {
	patch: "Would you like to make the following edits?",
	input: "Would you like to send the following input?",
	launch: "Would you like to run the following command?",
};
const tokenNumber: Intl.NumberFormat = new Intl.NumberFormat("zh-CN");

/**
 * 阻止已由应用消费的数据继续到焦点组件
 * @param event 真实键盘或粘贴事件
 */
function consume(event: KeyEvent | PasteEvent): void {
	event.preventDefault();
	event.stopPropagation();
}

/**
 * 以一行文字报告本轮用量
 * @param usage 模型报告的统计
 * @param contextWindow 配置的上下文容量
 */
function tokenLine(usage: ITokenUsageInfo | undefined, contextWindow: number | undefined): string {
	if (usage === undefined) {
		return "";
	}

	const counts: string[] = [];
	if (usage.inputTokens !== undefined) {
		counts.push(`输入 ${tokenNumber.format(usage.inputTokens)}`);
	}

	if (usage.outputTokens !== undefined) {
		counts.push(`输出 ${tokenNumber.format(usage.outputTokens)}`);
	}

	if (usage.totalTokens !== undefined) {
		counts.push(`合计 ${tokenNumber.format(usage.totalTokens)}`);
	}

	if (contextWindow !== undefined) {
		const used: string = usage.contextTokens === undefined ? "" : `${tokenNumber.format(usage.contextTokens)}/`;
		counts.push(`上下文 ${used}${tokenNumber.format(contextWindow)}`);
	}

	return counts.length === 0 ? "" : `Token · ${counts.join(" · ")}`;
}

class TerminalView {
	private readonly renderer: CliRenderer;
	private readonly controller: TTerminalController;
	private readonly theme: ITerminalTheme;
	private readonly layout: BoxRenderable;
	private readonly guide: TerminalGuide;
	private readonly picker: TerminalSessionPicker;
	private readonly transcript: TerminalTranscript;
	private readonly welcome: TerminalWelcome;
	private readonly terminal: TerminalPane;
	private readonly composer: BoxRenderable;
	private readonly editor: TextareaRenderable;
	private readonly commandMenu: BoxRenderable;
	private readonly commandRows: TextRenderable[] = [];
	private readonly footer: TextRenderable;
	private readonly approval: BoxRenderable;
	private readonly approvalTitle: TextRenderable;
	private readonly approvalScroll: ScrollBoxRenderable;
	private readonly approvalBody: TextRenderable;
	private readonly approvalClipping: TextRenderable;
	private readonly approvalRows: IApprovalRow[] = [];
	private readonly unsubscribe: () => void;
	private readonly ticker: NodeJS.Timeout;
	private readonly onExit: () => void;
	private sessionId: string | undefined;
	private inputBlocked: boolean = false;
	private approvalId: string | undefined;
	private paintedApprovalId: string | undefined;
	private guidePage: TGuidePage | undefined;
	private matches: readonly TTerminalCommand[] = [];
	private commandInput: string = "";
	private commandIndex: number = 0;
	private approvalChoice: number = defaultApprovalChoice;
	private composerHeight: number = 3;
	private historyIndex: number | undefined;
	private unsent: IDraft | undefined;
	private footerText: string = "";
	private disposed: boolean = false;

	/**
	 * 安装会话、审批和交互终端共用的界面
	 * @param renderer 负责外层终端的渲染器
	 * @param controller 业务状态和受信任输入入口
	 * @param onExit 会话要求结束时的回调
	 * @param theme 当前外层终端色板派生出的样式
	 */
	public constructor(
		renderer: CliRenderer, controller: TTerminalController, onExit: () => void, theme: ITerminalTheme,
	) {
		this.renderer = renderer;
		this.controller = controller;
		this.onExit = onExit;
		this.theme = theme;
		const context: RenderContext = renderer.root.ctx;
		renderer.setBackgroundColor(theme.background);
		this.layout = new BoxRenderable(context, {
			id: "nano", width: "100%", height: "100%", flexDirection: "column",
			backgroundColor: theme.background,
		});
		this.guide = new TerminalGuide(context, theme);
		this.picker = new TerminalSessionPicker(context, theme);
		this.transcript = new TerminalTranscript(context, theme, sessionHeader(controller.snapshot().workspaceRoot));
		this.welcome = new TerminalWelcome(context, theme, this.runWelcomeAction.bind(this));
		this.terminal = new TerminalPane(
			context, controller.attachTerminal.bind(controller), this.focusEditor.bind(this), theme,
		);
		this.editor = new TextareaRenderable(context, {
			id: "composer", flexGrow: 1, flexBasis: 0, minWidth: 0, wrapMode: "word",
			backgroundColor: theme.composer, focusedBackgroundColor: theme.composer,
			textColor: theme.text, placeholderColor: theme.muted, cursorColor: theme.text,
			onSubmit: this.submitDraft.bind(this),
			keyBindings: [
				{ name: "return", action: "submit" },
				{ name: "return", shift: true, action: "newline" },
				{ name: "linefeed", action: "newline" },
			],
		});
		this.composer = new BoxRenderable(context, {
			height: 3, flexDirection: "row", flexShrink: 0,
			backgroundColor: theme.composer,
			...(theme.composerRule === undefined ? { paddingY: 1 }
				: { border: ["top", "bottom"], borderColor: theme.composerRule }),
		});
		this.composer.add(new TextRenderable(context, {
			content: t`${bold("›")} `, fg: theme.accent, width: 2, flexShrink: 0,
		}));
		this.composer.add(this.editor);
		this.commandMenu = new BoxRenderable(context, {
			flexShrink: 0, flexDirection: "column", overflow: "hidden",
			backgroundColor: theme.background,
			visible: false,
		});
		for (const name of commandNames) {
			const row: TextRenderable = new TextRenderable(context, {
				id: `suggest-${name}`, height: 1, flexShrink: 0, truncate: true,
			});
			this.commandRows.push(row);
			this.commandMenu.add(row);
		}

		this.footer = new TextRenderable(context, {
			id: "session-status", fg: theme.muted, wrapMode: "word", flexShrink: 0, maxHeight: 5, marginX: 2,
		});
		this.layout.add(this.transcript.root);
		this.layout.add(this.welcome.root);
		this.layout.add(this.terminal.view);
		this.layout.add(this.guide.view);
		this.layout.add(this.commandMenu);
		this.layout.add(this.picker.view);
		this.layout.add(this.composer);
		this.layout.add(this.footer);

		this.approval = new BoxRenderable(context, {
			id: "approval", width: "100%", flexDirection: "column", paddingTop: 1,
			backgroundColor: theme.background, flexShrink: 0, visible: false,
		});
		this.approvalTitle = new TextRenderable(context, {
			fg: theme.text, attributes: TextAttributes.BOLD, wrapMode: "word", flexShrink: 0, marginX: 2,
		});
		this.approval.add(this.approvalTitle);
		this.approvalScroll = new ScrollBoxRenderable(context, {
			flexGrow: 1, flexBasis: 0, minHeight: 1, marginX: 2, marginY: 1,
			scrollbarOptions: { visible: false },
		});
		this.approvalBody = new TextRenderable(context, {
			fg: theme.text, width: "100%", wrapMode: "word", flexShrink: 0,
		});
		this.approvalScroll.add(this.approvalBody);
		this.approval.add(this.approvalScroll);
		this.approvalClipping = new TextRenderable(context, {
			content: "  […] PgUp / PgDn to view all", fg: theme.muted, height: 1, flexShrink: 0, visible: false,
		});
		this.approval.add(this.approvalClipping);
		for (const choice of choices) {
			const row: BoxRenderable = new BoxRenderable(context, { flexDirection: "row", flexShrink: 0 });
			const marker: TextRenderable = new TextRenderable(context, { width: 5, height: 1, flexShrink: 0 });
			const label: TextRenderable = new TextRenderable(context, {
				content: choice.label, flexGrow: 1, flexBasis: 0, minWidth: 0, wrapMode: "word", marginRight: 2,
			});
			row.add(marker);
			row.add(label);
			this.approval.add(row);
			this.approvalRows.push({ marker, label });
		}

		this.approval.add(new TextRenderable(context, {
			content: t`${dim("Press enter to confirm or esc to cancel")}`, fg: theme.text,
			wrapMode: "word", flexShrink: 0, marginX: 2,
		}));
		this.layout.add(this.approval);
		renderer.root.add(this.layout);

		const update: () => void = this.refresh.bind(this);
		this.unsubscribe = controller.subscribe(update);
		this.ticker = setInterval(update, 200);
		this.ticker.unref();
		renderer.keyInput.prependListener("keypress", this.onKey);
		renderer.keyInput.prependListener("keyrelease", this.onKeyRelease);
		renderer.keyInput.prependListener("paste", this.onPaste);
		renderer.on(CliRenderEvents.RESIZE, this.onResize);
		renderer.on(CliRenderEvents.FRAME, this.onFrame);
		this.editor.onContentChange = this.updateDraft.bind(this);
		this.onResize();
		this.refresh();
		this.focusEditor();
	}

	/** 释放与渲染器、控制器及 PTY 关联的资源 */
	public dispose(): void {
		if (this.disposed) {
			return;
		}

		this.disposed = true;
		this.unsubscribe();
		clearInterval(this.ticker);
		this.renderer.keyInput.off("keypress", this.onKey);
		this.renderer.keyInput.off("keyrelease", this.onKeyRelease);
		this.renderer.keyInput.off("paste", this.onPaste);
		this.renderer.off(CliRenderEvents.RESIZE, this.onResize);
		this.renderer.off(CliRenderEvents.FRAME, this.onFrame);
		this.terminal.dispose();
		this.layout.destroyRecursively();
	}

	/** 读取状态并优先展示独占式审批 */
	private refresh(): void {
		if (this.disposed) {
			return;
		}

		const state: ITerminalState = this.controller.snapshot();
		if (state.exitRequested) {
			this.onExit();
			return;
		}

		if (state.sessionId !== this.sessionId) {
			this.sessionId = state.sessionId;
			this.resetConversation(state);
		}

		const approval: IApprovalView | undefined = state.approval;
		this.updateInputMode(state);
		if (approval?.id !== this.approvalId) {
			this.approvalId = approval?.id;
			this.paintedApprovalId = undefined;
			this.approvalChoice = defaultApprovalChoice;
			this.approval.visible = approval !== undefined;
			if (approval !== undefined) {
				this.approvalTitle.content = approvalHeadings[approval.request.action.kind];
				this.approvalBody.content = approval.text;
				this.resizeApproval();
				this.approvalScroll.scrollTo(0);
				this.showApprovalChoice();
				this.renderer.requestRender();
			}
		}

		this.commandMenu.visible = !this.inputBlocked && this.matches.length > 0;
		this.terminal.update(state.jobs, this.renderer.height);
		this.guide.show(!this.inputBlocked && !this.commandMenu.visible ? this.guidePage : undefined,
			state, tokenLine(state.usage, state.contextWindow));
		const empty: boolean = state.messages.length === 0 && state.liveTools.length === 0
			&& state.streamingText === undefined;
		this.welcome.root.visible = empty && !this.inputBlocked;
		this.transcript.root.visible = !this.welcome.root.visible;
		if (this.welcome.root.visible) {
			this.welcome.update(state);
		}

		this.transcript.update(state);
		this.updateStatus(state);
	}

	/**
	 * 清理上一会话的视图，避免旧行和草稿影响恢复首屏
	 * @param state 新会话的控制器快照
	 */
	private resetConversation(state: ITerminalState): void {
		this.guidePage = undefined;
		this.editor.setText("");
		this.historyIndex = undefined;
		this.unsent = undefined;
		// 消息编号在各会话内独立分配，清空旧行后再绘制新会话
		this.transcript.update({ ...state, messages: [], liveTools: [], streamingText: undefined });
		this.transcript.view.scrollTo(Infinity);
	}

	/**
	 * 审批优先于会话选择，切换完成后恢复输入焦点
	 * @param state 通知中携带的审批和会话切换状态
	 */
	private updateInputMode(state: ITerminalState): void {
		const approving: boolean = state.approval !== undefined;
		const switching: boolean = state.sessionSwitching === true;
		this.picker.show(!approving && !switching ? state.sessionPicker : undefined, state.sessionNotice);
		const composing: boolean = !approving && !this.picker.view.visible;
		this.composer.visible = composing;
		this.footer.visible = composing;

		const blocked: boolean = !composing || switching;
		if (this.inputBlocked !== blocked) {
			this.inputBlocked = blocked;
			this.terminal.setBlocked(blocked);
			if (blocked) {
				this.editor.blur();
			} else {
				this.focusEditor();
			}
		}
	}

	/**
	 * 计算输入下方的模型、目录、权限和本地运行状态
	 * @param state 控制器提供的当前状态
	 */
	private updateStatus(state: ITerminalState): void {
		const contextUsed: number | undefined = state.usage?.contextTokens;
		const context: string = contextUsed !== undefined && state.contextWindow !== undefined && state.contextWindow > 0
			? ` · Context ${String(Math.round(100 * contextUsed / state.contextWindow))}% used` : "";
		const effort: string = state.reasoningEffort === undefined ? "" : ` ${state.reasoningEffort}`;
		const model: string = safeTerminalText(state.model) + effort;
		const scope: string = !state.executionAvailable ? "本地执行不可用"
			: state.scope === "workspace" ? "工作区权限" : "宿主权限";
		const lines: string[] = this.welcome.root.visible ? []
			: [`${model} · ${scope} · ${displayDirectory(state.workspaceRoot)}${context}`];

		if (state.sessionSwitching === true) {
			lines.push("正在切换会话…");
		} else if (state.sessionReadOnly === true) {
			lines.push("会话只读 · /new 新建 · /resume 切换");
		}

		if (state.sessionNotice !== undefined) {
			lines.push(safeTerminalText(state.sessionNotice));
		}

		if (state.permissionStatus !== undefined) {
			lines.push(safeTerminalText(state.permissionStatus));
		}

		const jobs: string[] = [];
		for (const job of state.jobs) {
			if (job.status === "running" || job.status === "stopping") {
				const title: string = safeTerminalText(job.description).replace(/\s+/gu, " ");
				jobs.push(`${title} [${job.scope} · ${job.status === "running" ? "运行中" : "回收中"}]`);
			}
		}

		if (jobs.length > 0) {
			lines.push(`作业 · ${jobs.join(" · ")}`);
		}

		if (this.terminal.hasJobs) {
			lines.push(this.terminal.focused ? "F6 返回对话 · F7 切换作业" : "F6 去交互终端 · F7 切换作业");
		}

		if (!this.commandMenu.visible) {
			if (this.guidePage !== undefined) {
				lines.push(this.guidePage === "help" ? "? / esc close" : "esc close");
			} else if (state.streamingText !== undefined) {
				const unsent: string = this.editor.plainText.trim() === "" ? "" : "Draft not sent · ";
				lines.push(`${unsent}esc to interrupt`);
			} else if (this.editor.plainText === "") {
				lines.push(this.welcome.root.visible ? "Ctrl+C 退出" : "? for shortcuts");
			}
		}

		const footer: string = lines.join("\n");
		if (footer !== this.footerText) {
			this.footerText = footer;
			this.footer.content = footer;
		}
	}

	/**
	 * 让欢迎页快捷入口复用正常的本地命令与帮助面板
	 * @param action 点击的入口
	 */
	private runWelcomeAction(action: TWelcomeAction): void {
		if (!this.welcome.root.visible || this.inputBlocked || this.terminal.focused) {
			return;
		}

		if (action === "help") {
			this.toggleHelp();
		} else {
			this.guidePage = undefined;
			this.refresh();
			void this.controller.submit(`/${action}`);
		}
	}

	/** 切换快捷键面板并维持编辑器焦点 */
	private toggleHelp(): void {
		this.guidePage = this.guidePage === "help" ? undefined : "help";
		this.refresh();
	}

	/** 更新编辑草稿影响的菜单、输入框高度和底栏 */
	private updateDraft(): void {
		this.updateCommandMatches();
		this.resizeComposer();
		this.updateStatus(this.controller.snapshot());
	}

	/** 根据当前草稿更新可用的命令建议 */
	private updateCommandMatches(): void {
		const input: string = this.editor.plainText;
		if (input === this.commandInput) {
			return;
		}

		this.commandInput = input;
		this.matches = commandMatches(input);
		this.commandIndex = 0;
		this.renderCommandMenu();
	}

	/** 绘制命令建议和当前高亮选项 */
	private renderCommandMenu(): void {
		const state: ITerminalState = this.controller.snapshot();
		this.commandMenu.visible = !this.inputBlocked && this.matches.length > 0;
		for (const [index, row] of this.commandRows.entries()) {
			const name: TTerminalCommand | undefined = this.matches[index];
			row.visible = name !== undefined;
			if (name !== undefined) {
				const selected: boolean = index === this.commandIndex;
				const padding: string = " ".repeat(Math.max(2, 14 - name.length));
				const description: string = terminalCommands[name].description;
				if (selected) {
					row.content = `› ${name}${padding}${description}`;
				} else {
					row.content = t`  ${bold(name)}${padding}${dim(description)}`;
				}

				row.attributes = selected ? this.theme.selectionAttributes : 0;
				row.fg = selected ? this.theme.selectionText : this.theme.text;
				row.bg = selected ? this.theme.selection : this.theme.background;
			}
		}

		this.guide.show(this.commandMenu.visible || this.inputBlocked ? undefined : this.guidePage,
			state, tokenLine(state.usage, state.contextWindow));
		this.updateStatus(state);
	}

	/** 只有全局输入恢复且界面存活时才恢复编辑器焦点 */
	private focusEditor(): void {
		if (!this.disposed && !this.renderer.isDestroyed && !this.inputBlocked) {
			this.editor.focus();
		}
	}

	/** 保留忙碌期间的草稿，除非用户提交的是本地指令 */
	private submitDraft(): void {
		const draft: string = this.editor.plainText;
		const state: ITerminalState = this.controller.snapshot();
		if (draft.trim() === "" || this.inputBlocked) {
			return;
		}

		const command: ReturnType<typeof parseTerminalCommand> = parseTerminalCommand(draft);
		const action: TTerminalAction | undefined = command?.action;
		if (action === "home" || action === "help" || action === "status") {
			this.editor.setText("");
			this.updateDraft();
			this.guidePage = action === "home" ? undefined : action;
			if (action === "home") {
				this.transcript.view.scrollTo(0);
			} else if (action === "status") {
				void this.controller.submit(draft);
			}

			this.refresh();
			return;
		}

		if ((state.streamingText !== undefined || state.sessionReadOnly === true) && command === undefined) {
			return;
		}

		this.guidePage = undefined;
		this.editor.setText("");
		this.updateDraft();
		this.historyIndex = undefined;
		this.unsent = undefined;
		void this.controller.submit(draft);
	}

	/**
	 * 会话列表独占键盘，选择项使用完整 ID 请求控制器恢复
	 * @param key 当前真实按键
	 */
	private pickerKey(key: KeyEvent): void {
		consume(key);
		if (key.ctrl || key.meta || key.option || key.shift) {
			return;
		}

		if (key.name === "escape") {
			this.controller.dismissSessionPicker();
		} else if (key.name === "up" || key.name === "down" || key.name === "pageup" || key.name === "pagedown") {
			this.picker.move(key.name === "up" || key.name === "pageup" ? -1 : 1,
				key.name === "pageup" || key.name === "pagedown");
		} else if (key.name === "return" && key.eventType === "press" && key.repeated !== true) {
			const id: string | undefined = this.picker.selected?.id;
			if (id !== undefined) {
				void this.controller.submit(`/resume ${id}`);
			}
		}
	}

	/**
	 * 在多行缓冲区的边界翻阅历史，离开历史时恢复此前的草稿和光标
	 * @param direction 负值查阅较旧记录，正值回到较新记录
	 * @returns 是否接管方向键
	 */
	private browseHistory(direction: -1 | 1): boolean {
		const row: number = this.editor.logicalCursor.row;
		if ((direction === -1 && row > 0) || (direction === 1 && row < this.editor.lineCount - 1)) {
			return false;
		}

		const history: readonly string[] = this.controller.inputHistory;
		const index: number = this.historyIndex ?? history.length;
		const nextIndex: number = Math.max(0, Math.min(index + direction, history.length));
		if (nextIndex === index) {
			return false;
		}

		const next: string | undefined = history[nextIndex];
		if (next === undefined) {
			if (this.unsent !== undefined) {
				this.editor.setText(this.unsent.text);
				this.editor.cursorOffset = this.unsent.cursor;
			}

			this.historyIndex = undefined;
			this.unsent = undefined;
		} else {
			this.unsent ??= { text: this.editor.plainText, cursor: this.editor.cursorOffset };
			this.historyIndex = nextIndex;
			this.editor.setText(next);
			this.editor.gotoBufferEnd();
		}

		return true;
	}

	/** 突出当前选择，拒绝始终是新请求的默认项 */
	private showApprovalChoice(): void {
		for (const [index, row] of this.approvalRows.entries()) {
			const selected: boolean = index === this.approvalChoice;
			row.marker.content = `${selected ? "›" : " "} ${String(index + 1)}. `;
			row.marker.fg = selected ? this.theme.accent : this.theme.text;
			row.label.fg = row.marker.fg;
			row.marker.attributes = selected ? TextAttributes.BOLD : 0;
			row.label.attributes = row.marker.attributes;
		}
	}

	/**
	 * 审批独占键盘，只接受当前已绘制请求的独立按键
	 * @param key 终端解析的按键
	 * @param approval 当前审批及其唯一编号
	 */
	private approvalKey(key: KeyEvent, approval: IApprovalView): void {
		consume(key);
		if (key.name === "escape") {
			this.controller.cancelTurn();
			return;
		}

		if (this.paintedApprovalId !== approval.id || key.eventType !== "press" || key.repeated === true) {
			return;
		}

		if (key.name === "left" || key.name === "up" || key.name === "right" || key.name === "down") {
			const next: number = key.name === "right" || key.name === "down" ? 1 : -1;
			this.approvalChoice = (this.approvalChoice + next + choices.length) % choices.length;
			this.showApprovalChoice();
		} else if (key.name === "return" && !key.ctrl && !key.meta && !key.option && !key.shift) {
			const choice: IApprovalChoice | undefined = choices[this.approvalChoice];
			if (choice !== undefined) {
				this.controller.decideApproval(approval.id, choice.decision);
			}
		} else if (key.name === "pageup" || key.name === "pagedown") {
			this.approvalScroll.scrollBy(key.name === "pageup" ? -1 : 1, "viewport");
		}
	}

	/**
	 * 先收起仍可见的面板或详情，再允许下一次 Esc 取消轮次
	 * @param busy 当前是否有可取消的模型轮次
	 */
	private handleEscape(busy: boolean): boolean {
		if (this.guidePage !== undefined) {
			this.guidePage = undefined;
			this.refresh();
			return true;
		}

		if (this.transcript.closeDetails()) {
			return true;
		}

		if (busy) {
			this.controller.cancelTurn();
		}

		return busy;
	}

	/**
	 * 先处理应用快捷键，再把普通按键交给当前焦点组件
	 * @param key 终端解析的按键
	 */
	private readonly onKey: (key: KeyEvent) => void = (key: KeyEvent): void => {
		if (key.ctrl && key.name === "c" && !key.shift && !key.meta && !key.option) {
			consume(key);
			this.controller.requestExit();
			return;
		}

		const state: ITerminalState = this.controller.snapshot();
		if (state.approval !== undefined) {
			this.approvalKey(key, state.approval);
			return;
		}

		if (state.sessionSwitching === true) {
			consume(key);
			return;
		}

		if (this.picker.view.visible) {
			this.pickerKey(key);
			return;
		}

		if (key.name === "f6" || key.name === "f7") {
			consume(key);
			const focused: boolean = key.name === "f6" ? this.terminal.toggleFocus() : this.terminal.focusNext();
			if (!focused) {
				this.focusEditor();
			}

			this.refresh();
			return;
		}

		if (this.terminal.focused) {
			return;
		}

		if (key.name === "/" && !key.shift && !key.ctrl && !key.meta && !key.option && this.editor.plainText === "") {
			consume(key);
			this.editor.setText("/");
			this.editor.gotoBufferEnd();
			this.updateCommandMatches();
			return;
		}

		this.updateCommandMatches();
		if (this.commandMenu.visible && this.handleMenuKey(key)) {
			return;
		}

		if (key.name === "?" && this.editor.plainText === "") {
			consume(key);
			this.toggleHelp();
		} else if (key.name === "escape") {
			if (this.handleEscape(state.streamingText !== undefined)) {
				consume(key);
			}
		} else if ((key.meta || key.option) && (key.name === "up" || key.name === "down")) {
			consume(key);
			this.transcript.selectTool(key.name === "up" ? -1 : 1);
		} else if ((key.meta || key.option) && key.name === "return") {
			consume(key);
			this.transcript.toggleSelected();
		} else if (key.ctrl && key.name === "end" && this.transcript.scrollToBottom()) {
			consume(key);
		} else if (key.name === "pageup" || key.name === "pagedown") {
			consume(key);
			const activeView: ScrollBoxRenderable = this.guide.view.visible ? this.guide.view : this.transcript.view;
			activeView.scrollBy(key.name === "pageup" ? -1 : 1, "viewport");
		} else if (!key.shift && !key.ctrl && !key.meta && !key.option && (key.name === "up" || key.name === "down")) {
			if (this.browseHistory(key.name === "up" ? -1 : 1)) {
				consume(key);
			}
		}
	};

	/**
	 * 处理命令菜单的导航和选择，其余输入继续交给编辑器
	 * @param key 最新终端键盘事件
	 */
	private handleMenuKey(key: KeyEvent): boolean {
		if (key.name === "up" || key.name === "down") {
			const shift: number = key.name === "up" ? -1 : 1;
			this.commandIndex = (this.commandIndex + this.matches.length + shift) % this.matches.length;
			this.renderCommandMenu();
		} else if (key.name === "escape") {
			this.matches = [];
			this.renderCommandMenu();
		} else if ((key.name === "return" || key.name === "tab") && !key.shift && !key.ctrl && !key.meta) {
			const selected: TTerminalCommand | undefined = this.matches[this.commandIndex];
			if (selected !== undefined) {
				this.editor.setText(key.name === "tab" ? `${selected} ` : selected);
				this.editor.gotoBufferEnd();
				if (key.name === "return") {
					this.submitDraft();
				}
			}
		} else {
			return false;
		}

		consume(key);
		return true;
	}

	/**
	 * 阻止释放按键被转发给独占输入之后的终端组件
	 * @param key 终端解析的释放事件
	 */
	private readonly onKeyRelease: (key: KeyEvent) => void = (key: KeyEvent): void => {
		if (this.inputBlocked || key.name === "f6" || key.name === "f7") {
			consume(key);
		}
	};

	/**
	 * 独占输入期间粘贴不能进入编辑器或 PTY
	 * @param paste 粘贴事件
	 */
	private readonly onPaste: (paste: PasteEvent) => void = (paste: PasteEvent): void => {
		if (this.inputBlocked) {
			consume(paste);
		}
	};

	/** 审批内容至少出现在一帧后才能接受确认 */
	private readonly onFrame: () => void = (): void => {
		this.paintedApprovalId = this.approvalId;
		if (!this.inputBlocked && !this.terminal.focused) {
			this.updateCommandMatches();
			this.resizeComposer();
		} else if (this.approvalId !== undefined) {
			const visible: boolean = this.approvalScroll.scrollHeight > this.approvalScroll.viewport.height
				+ (this.approvalClipping.visible ? 1 : 0);
			if (this.approvalClipping.visible !== visible) {
				this.approvalClipping.visible = visible;
			}
		}
	};

	/** 在较矮的终端保留对话空间，并更新交互窗格布局 */
	private readonly onResize: () => void = (): void => {
		const prompt: string = this.renderer.width >= 50 ? "Ask nca about your project" : "Ask nca";
		this.editor.placeholder = t`${dim(`${prompt} · `)}${fg(this.theme.accent)("/")}${dim(" for commands")}`;
		this.resizeComposer();
		this.guide.resize(this.renderer.width, this.renderer.height);
		this.picker.resize(this.renderer.height);
		this.welcome.resize(this.renderer.width, this.renderer.height);
		this.resizeApproval();
		this.refresh();
	};

	/** 编辑区随草稿增长并为对话保留空间 */
	private resizeComposer(): void {
		const rows: number = Math.max(this.editor.lineCount, this.editor.virtualLineCount);
		const height: number = 2 + Math.min(rows, Math.max(1, Math.floor(this.renderer.height / 4)));
		if (height !== this.composerHeight) {
			this.composerHeight = height;
			this.composer.height = height;
		}
	}

	/** 将审批放在底部，长命令和补丁可独立滚动 */
	private resizeApproval(): void {
		const body: string = this.controller.snapshot().approval?.text ?? "";
		const width: number = Math.max(1, this.renderer.width - 5);
		let bodyRows: number = 0;
		for (const line of body.split("\n")) {
			bodyRows += Math.max(1, Math.ceil(line.length / width));
		}

		this.approval.height = Math.min(this.renderer.height, 8 + bodyRows + (this.renderer.width < 50 ? 2 : 0));
	}
}

/**
 * 将应用挂载到现有 OpenTUI 渲染器
 * @param renderer 会话使用的渲染器
 * @param controller 会话业务接口
 * @param onExit 用户退出会话时的处理函数
 * @param theme 当前终端色板派生出的样式
 * @returns 清理界面资源的函数
 */
export function mountTerminal(
	renderer: CliRenderer, controller: TTerminalController, onExit: () => void, theme: ITerminalTheme = terminalTheme(),
): () => void {
	const view: TerminalView = new TerminalView(renderer, controller, onExit, theme);
	return view.dispose.bind(view);
}

/**
 * 在同一个 alternate screen 中运行完整会话并等待终端恢复
 * @param controller 持有会话状态的控制器
 * @param signal CLI 程序用于处理外部关闭的信号
 */
export async function runTerminal(controller: TerminalController, signal?: AbortSignal): Promise<void> {
	const renderer: CliRenderer = await createCliRenderer({
		screenMode: "alternate-screen", consoleMode: "disabled", autoFocus: false, exitOnCtrlC: false,
		exitSignals: [], enableMouseMovement: false, useMouse: true, useKittyKeyboard: { disambiguate: true, events: true },
	});
	let dispose: (() => void) | undefined;
	let failure: Error | undefined;
	/** 清理视图及其 PTY 订阅后恢复外层终端 */
	const stop: () => void = (): void => {
		try {
			dispose?.();
		} catch (cause) {
			failure ??= new Error("清理终端界面失败", { cause });
		} finally {
			renderer.destroy();
		}
	};

	/**
	 * 保存首个渲染错误并执行正常的终端恢复流程
	 * @param event OpenTUI 报告的绘制异常
	 */
	const onError: (event: CliRendererErrorEvent) => void = (event: CliRendererErrorEvent): void => {
		failure ??= event.error;
		stop();
	};

	renderer.on(CliRenderEvents.RENDER_ERROR, onError);
	signal?.addEventListener("abort", stop, { once: true });
	try {
		if (signal?.aborted === true) {
			return;
		}

		const theme: ITerminalTheme = await readTerminalTheme(renderer);
		if (!renderer.isDestroyed) {
			dispose = mountTerminal(renderer, controller, stop, theme);
			renderer.start();
		}

		await renderer.closed;
		if (failure !== undefined) {
			throw failure;
		}
	} finally {
		signal?.removeEventListener("abort", stop);
		renderer.off(CliRenderEvents.RENDER_ERROR, onError);
		stop();
		await renderer.closed;
	}
}
