// 底部输入、菜单与审批布局移植自 OpenAI Codex CLI，事件仍由 nca 控制器结算
// 上游许可、版权及源码版本见 licenses/codex
import { randomUUID } from "node:crypto";

import {
	bold, BoxRenderable, type CliRenderer, type CliRendererErrorEvent, CliRenderEvents, createCliRenderer, dim, fg,
	type KeyEvent, measureEditText, type MouseEvent, type PasteEvent, type RenderContext, ScrollBoxRenderable, t,
	TextareaRenderable, TextAttributes, type TextChunk, TextRenderable,
} from "@opentui/core";

import { hasFileReferences, type IFileReferenceInput } from "../agent/sessions/fileReferences.js";
import type { IVerificationEvidence } from "../agent/sessions/review.js";
import type { TInputDecision } from "../agent/sessions/runtime.js";
import type { ISessionWorkspace } from "../agent/sessions/workspace.js";
import type { ITokenUsageInfo } from "../types.js";
import type { IApprovalView, TApprovalDecision } from "./approvals.js";
import type { IModelInput, ITerminalState, TerminalController } from "./controller.js";
import { copyReviewPath, openReviewInVSCode } from "./reviewEditor.js";
import { TerminalChoicePanel } from "./terminalChoice.js";
import { terminalClick } from "./terminalClick.js";
import {
	commandMatches, commandNames, parseTerminalCommand, terminalCommands, type TTerminalAction, type TTerminalCommand,
} from "./terminalCommands.js";
import { TerminalFilePicker } from "./terminalFilePicker.js";
import { TerminalPane } from "./terminalPane.js";
import {
	displayDirectory, sessionHeader, TerminalGuide, TerminalSessionPicker, type TGuidePage,
} from "./terminalPanels.js";
import { TerminalPreview } from "./terminalPreview.js";
import { reviewSummary, TerminalReview, type TReviewView } from "./terminalReview.js";
import { TerminalSettings } from "./terminalSettings.js";
import { safeTerminalText } from "./terminalText.js";
import { type ITerminalTheme, readTerminalTheme, terminalTheme } from "./terminalTheme.js";
import { TerminalTranscript } from "./terminalTranscript.js";
import { shortenTerminalPath, TerminalWelcome, type TWelcomeAction } from "./terminalWelcome.js";

/** 渲染器只持有交互所需的控制器接口 */
export type TTerminalController = Pick<TerminalController,
	"snapshot" | "subscribe" | "inputHistory" | "submit" | "cancelTurn" | "requestExit" |
	"decideApproval" | "attachTerminal" | "dismissSessionPicker" | "fileReferencePaths" |
	"previewFileReference" | "prepareFileReferences" | "submitInput" | "readFilePreview"
> & Partial<Pick<TerminalController,
	"rerunVerification" | "stopVerificationJob" | "choose" | "dismissChoice" | "unarchiveSession" | "refreshChecks"
>>;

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

/** 需要两次独立按键的操作 */
type TConfirmation = "interrupt" | "quit";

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
const confirmationHint: Readonly<Record<TConfirmation, string>> = {
	interrupt: "再按 Esc 中断", quit: "再按 Ctrl+C 退出",
};

/**
 * 判断按键是否独立按下，避免长按越过确认步骤
 * @param key 终端解析的按键
 */
function freshPress(key: KeyEvent): boolean {
	return key.eventType === "press" && key.repeated !== true;
}

/**
 * 判断是否还有 Ctrl 和 Shift 以外的组合键
 * @param key 终端解析的按键
 */
function extraModifiers(key: KeyEvent): boolean {
	return key.meta || key.option || key.super === true || key.hyper === true;
}

/**
 * 只允许无修饰键导航应用面板
 * @param key 终端解析的按键
 */
function plainKey(key: KeyEvent): boolean {
	return !key.ctrl && !key.shift && !extraModifiers(key);
}

/**
 * 匹配只带 Ctrl 修饰的指定键
 * @param key 终端解析的按键
 * @param name 要匹配的按键名
 */
function controlKey(key: KeyEvent, name: string): boolean {
	return key.name === name && key.ctrl && !key.shift && !extraModifiers(key);
}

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
	private readonly screen: BoxRenderable;
	private readonly layout: BoxRenderable;
	private readonly divider: BoxRenderable;
	private readonly preview: TerminalPreview;
	private readonly guide: TerminalGuide;
	private readonly picker: TerminalSessionPicker;
	private readonly choice: TerminalChoicePanel;
	private readonly settings: TerminalSettings;
	private readonly review: TerminalReview;
	private readonly reviewSummary: TextRenderable;
	private readonly reviewAlert: TextRenderable;
	private readonly diffLink: TextRenderable;
	private readonly evidenceLink: TextRenderable;
	private readonly reviewLinks: BoxRenderable;
	private readonly transcript: TerminalTranscript;
	private readonly welcome: TerminalWelcome;
	private readonly terminal: TerminalPane;
	private readonly composer: BoxRenderable;
	private readonly marker: TextRenderable;
	private composerActive: boolean | undefined;
	private toolsActive: boolean = false;
	private readonly editor: TextareaRenderable;
	private readonly filePicker: TerminalFilePicker;
	private readonly commandMenu: BoxRenderable;
	private readonly commandRows: TextRenderable[] = [];
	private readonly dock: BoxRenderable;
	private readonly footer: TextRenderable;
	private readonly activity: TextRenderable;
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
	private workspaceRoot: string | undefined;
	private gitWorkspace: ITerminalState["gitWorkspace"];
	private inputBlocked: boolean = false;
	private approvalId: string | undefined;
	private paintedApprovalId: string | undefined;
	private readonly approvalKeys: Set<string> = new Set();
	private paintedChoiceId: string | undefined;
	private guidePage: TGuidePage | undefined;
	private matches: readonly TTerminalCommand[] = [];
	private commandInput: string = "";
	private commandIndex: number = 0;
	private approvalChoice: number = defaultApprovalChoice;
	private composerHeight: number = 3;
	private historyIndex: number | undefined;
	private unsent: IDraft | undefined;
	private fileAnchor: IDraft | undefined;
	private preparingReferences: AbortController | undefined;
	private submittingInput: AbortController | undefined;
	private draftRevision: number = 0;
	private draftText: string = "";
	private referenceError: string | undefined;
	private restoredDraft: string | undefined;
	private columns: number = 1;
	private dockRows: number = 1;
	private footerText: string = "";
	private activityText: string = "";
	private busy: boolean = false;
	private confirmation: TConfirmation | undefined;
	private confirmationDeadline: number = 0;
	private confirmationTimer: NodeJS.Timeout | undefined;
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
		this.screen = new BoxRenderable(context, {
			width: "100%", height: "100%", flexDirection: "row", justifyContent: "center", alignItems: "center",
			backgroundColor: theme.background,
		});
		this.layout = new BoxRenderable(context, { id: "nano", height: "100%", flexDirection: "column" });
		this.divider = new BoxRenderable(context, {
			width: 1, height: "100%", marginX: 1, visible: false, border: ["left"], borderColor: theme.muted,
		});
		this.preview = new TerminalPreview(context, theme, {
			close: this.returnFromPreview.bind(this), read: controller.readFilePreview.bind(controller),
			file: this.fileAction.bind(this),
		});
		this.guide = new TerminalGuide(context, theme);
		this.picker = new TerminalSessionPicker(context, theme, this.resumeFromList.bind(this));
		this.choice = new TerminalChoicePanel(context, theme, this.chooseProject.bind(this));
		this.settings = new TerminalSettings(context, theme);
		this.review = new TerminalReview(context, theme, {
			close: this.returnFromReview.bind(this), draft: this.acceptReviewDraft.bind(this),
			rerun: this.startReviewVerification.bind(this), stop: this.stopReviewVerification.bind(this),
			file: this.fileAction.bind(this), preview: this.previewChange.bind(this),
		});
		this.reviewSummary = new TextRenderable(context, {
			id: "review-summary", flexGrow: 1, flexBasis: 0, minWidth: 0, height: 1, truncate: true,
			wrapMode: "none", fg: theme.muted,
		});
		this.reviewAlert = new TextRenderable(context, {
			id: "review-alert", width: "100%", flexShrink: 0, maxHeight: 2, wrapMode: "word", fg: theme.error,
		});
		this.reviewLinks = new BoxRenderable(context, { height: 1, flexDirection: "row", flexShrink: 0 });
		this.diffLink = new TextRenderable(context, {
			id: "review-link-diff", height: 1, flexShrink: 0, fg: theme.link, attributes: TextAttributes.UNDERLINE,
			onMouse: terminalClick(this.clickReview.bind(this, "changes"), this.reviewIdentity.bind(this)),
		});
		this.evidenceLink = new TextRenderable(context, {
			id: "review-link-evidence", height: 1, flexShrink: 0, fg: theme.link, attributes: TextAttributes.UNDERLINE,
			onMouse: terminalClick(this.clickReview.bind(this, "verification"), this.reviewIdentity.bind(this)),
		});
		this.reviewLinks.add(this.reviewSummary);
		this.reviewLinks.add(this.diffLink);
		this.reviewLinks.add(this.evidenceLink);
		this.transcript = new TerminalTranscript(context, theme, sessionHeader(), this.previewLink.bind(this));
		this.welcome = new TerminalWelcome(context, theme, this.runWelcomeAction.bind(this));
		this.terminal = new TerminalPane(
			context, controller.attachTerminal.bind(controller), this.focusEditor.bind(this), theme,
		);
		this.editor = new TextareaRenderable(context, {
			id: "composer", flexGrow: 1, flexBasis: 0, minWidth: 0, wrapMode: "word",
			backgroundColor: theme.composer, focusedBackgroundColor: theme.composer,
			textColor: theme.quietText, focusedTextColor: theme.composerText,
			placeholderColor: theme.composerHint, cursorColor: theme.composerText,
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
		this.marker = new TextRenderable(context, {
			content: t`${bold("›")} `, fg: theme.composerMarker, width: 2, flexShrink: 0,
		});
		this.composer.add(this.marker);
		this.composer.add(this.editor);
		this.filePicker = new TerminalFilePicker(context, theme, {
			fileReferencePaths: controller.fileReferencePaths.bind(controller),
			previewFileReference: controller.previewFileReference.bind(controller),
		});
		this.commandMenu = new BoxRenderable(context, {
			id: "command-menu", flexShrink: 0, flexDirection: "column", overflow: "hidden",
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
			id: "session-status", fg: theme.muted, wrapMode: "none", truncate: true, height: 1, flexShrink: 0,
		});
		this.activity = new TextRenderable(context, {
			id: "session-activity", fg: theme.muted, wrapMode: "word", flexShrink: 0, maxHeight: 2,
		});
		this.dock = new BoxRenderable(context, {
			id: "composer-dock", flexDirection: "column", flexShrink: 0, width: "100%", visible: false,
		});
		this.layout.add(this.transcript.root);
		this.layout.add(this.welcome.root);
		this.layout.add(this.terminal.view);
		this.layout.add(this.reviewAlert);
		this.layout.add(this.reviewLinks);
		this.layout.add(this.dock);
		this.dock.add(this.guide.view);
		this.dock.add(this.commandMenu);
		this.dock.add(this.filePicker.view);
		this.dock.add(this.picker.view);
		this.dock.add(this.choice.view);
		this.layout.add(this.composer);
		this.layout.add(this.footer);
		this.layout.add(this.activity);

		this.approval = new BoxRenderable(context, {
			id: "approval", width: "100%", flexDirection: "column", flexShrink: 0, visible: false,
			border: ["top"], borderColor: theme.composerRule ?? theme.muted,
		});
		this.approvalTitle = new TextRenderable(context, {
			fg: theme.text, attributes: TextAttributes.BOLD, wrapMode: "word", flexShrink: 0, marginX: 1,
		});
		this.approval.add(this.approvalTitle);
		this.approvalScroll = new ScrollBoxRenderable(context, {
			flexGrow: 1, flexBasis: 0, minHeight: 1, marginX: 1,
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
				content: choice.label, flexGrow: 1, flexBasis: 0, minWidth: 0, wrapMode: "word", marginRight: 1,
			});
			row.add(marker);
			row.add(label);
			this.approval.add(row);
			this.approvalRows.push({ marker, label });
		}

		this.approval.add(new TextRenderable(context, {
			content: "Press enter to confirm or esc to cancel", fg: theme.muted,
			wrapMode: "word", flexShrink: 0, marginX: 1,
		}));
		this.dock.add(this.approval);
		this.screen.add(this.layout);
		this.screen.add(this.divider);
		this.screen.add(this.review.view);
		this.screen.add(this.preview.view);
		this.screen.add(this.settings.view);
		renderer.root.add(this.screen);

		const update: () => void = this.refresh.bind(this);
		this.unsubscribe = controller.subscribe(update);
		this.ticker = setInterval(update, 200);
		this.ticker.unref();
		renderer.keyInput.prependListener("keypress", this.onKey);
		renderer.keyInput.prependListener("keyrelease", this.onKeyRelease);
		renderer.keyInput.prependListener("paste", this.onPaste);
		renderer.on(CliRenderEvents.RESIZE, this.onResize);
		renderer.on(CliRenderEvents.FRAME, this.onFrame);
		renderer.on(CliRenderEvents.FOCUS, this.onFocusChange);
		renderer.on(CliRenderEvents.BLUR, this.onFocusChange);
		renderer.on(CliRenderEvents.FOCUSED_RENDERABLE, this.onFocusChange);
		this.editor.onContentChange = this.updateDraft.bind(this);
		this.onResize();
		this.focusEditor();
	}

	/** 释放与渲染器、控制器及 PTY 关联的资源 */
	public dispose(): void {
		if (this.disposed) {
			return;
		}

		this.disposed = true;
		this.submittingInput?.abort();
		this.closeFilePicker();
		this.cancelReferencePreparation();
		this.unsubscribe();
		clearInterval(this.ticker);
		this.clearConfirmation();
		this.renderer.keyInput.off("keypress", this.onKey);
		this.renderer.keyInput.off("keyrelease", this.onKeyRelease);
		this.renderer.keyInput.off("paste", this.onPaste);
		this.renderer.off(CliRenderEvents.RESIZE, this.onResize);
		this.renderer.off(CliRenderEvents.FRAME, this.onFrame);
		this.renderer.off(CliRenderEvents.FOCUS, this.onFocusChange);
		this.renderer.off(CliRenderEvents.BLUR, this.onFocusChange);
		this.renderer.off(CliRenderEvents.FOCUSED_RENDERABLE, this.onFocusChange);
		this.terminal.dispose();
		this.preview.close();
		this.review.reset();
		this.screen.destroyRecursively();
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

		if (state.sessionId !== this.sessionId || state.workspaceRoot !== this.workspaceRoot) {
			this.sessionId = state.sessionId;
			this.workspaceRoot = state.workspaceRoot;
			this.clearConfirmation();
			this.resetConversation(state);
		} else if (state.gitWorkspace?.branch !== this.gitWorkspace?.branch ||
			state.gitWorkspace?.head !== this.gitWorkspace?.head) {
			// 同一会话可能检出另一分支，失效的请求和选中行不能继续操作
			this.preview.close();
			this.review.close();
		}

		this.gitWorkspace = state.gitWorkspace;

		const failed: ITerminalState["failedDraft"] = state.failedDraft;
		if (failed !== undefined && failed.turnId !== this.restoredDraft) {
			this.restoredDraft = failed.turnId;
			// 轮次失败时允许恢复旧输入，用户新写的草稿优先保留
			if (this.editor.plainText === "") {
				this.editor.setText(failed.text);
				this.editor.gotoBufferEnd();
			}
		}

		const busy: boolean = state.streamingText !== undefined || state.reviewRunning === true;
		if (busy !== this.busy) {
			this.busy = busy;
			this.clearConfirmation();
		}

		const approval: IApprovalView | undefined = state.approval;
		this.updateInputMode(state);
		if (approval?.id !== this.approvalId) {
			this.clearConfirmation();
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

		this.terminal.update(state.jobs, this.renderer.height);
		const empty: boolean = state.messages.length === 0
			&& !busy;
		this.welcome.root.visible = empty && !this.inputBlocked;
		this.transcript.root.visible = !this.welcome.root.visible;
		if (this.welcome.root.visible) {
			this.welcome.update(state);
		}

		this.transcript.update(state);
		this.updateDock(state);
		this.updateStatus(state);
	}

	/**
	 * 重建会话视图，编辑器中的未确认原稿及光标继续由用户掌握
	 * @param state 新会话的控制器快照
	 */
	private resetConversation(state: ITerminalState): void {
		this.guidePage = undefined;
		this.closeFilePicker();
		this.cancelReferencePreparation();
		this.referenceError = undefined;
		this.restoredDraft = undefined;
		this.preview.close();
		this.review.reset();
		this.historyIndex = undefined;
		this.unsent = undefined;
		// 消息编号在各会话内独立分配，清空旧行后再绘制新会话
		this.transcript.update({ ...state, messages: [], streamingText: undefined });
		this.transcript.view.scrollTo(Infinity);
	}

	/**
	 * 审批优先于会话选择，切换完成后恢复输入焦点
	 * @param state 通知中携带的审批和会话切换状态
	 */
	private updateInputMode(state: ITerminalState): void {
		const approving: boolean = state.approval !== undefined;
		const switching: boolean = state.sessionSwitching === true;
		const choice: ITerminalState["choice"] = approving || switching ? undefined : state.choice;
		if (approving || switching || state.sessionPicker !== undefined || choice !== undefined) {
			this.closeFilePicker();
			this.cancelReferencePreparation();
		}

		this.picker.show(!approving && !switching && choice === undefined ? state.sessionPicker : undefined,
			state.sessionNotice, state.sessionId, approving);
		if (this.paintedChoiceId !== choice?.id) {
			this.paintedChoiceId = undefined;
		}

		this.choice.show(choice?.menu === undefined ? choice : undefined, approving);
		this.settings.show(choice?.menu === undefined ? undefined : choice);
		const canReview: boolean = !approving && !switching && !this.picker.view.visible && choice === undefined;
		this.updateReadingPanels(state, canReview);

		const current: NonNullable<ITerminalState["review"]>["current"] = state.review?.current;
		const restored: boolean = current !== undefined && current.id === state.review?.restored?.id;
		this.reviewLinks.visible = current !== undefined && (restored || (!this.busy && current.status !== undefined))
			&& canReview && this.layout.visible && !this.divider.visible;
		if (current !== undefined && this.reviewLinks.visible) {
			const summary: ReturnType<typeof reviewSummary> = reviewSummary(
				current, restored, state.review?.checkSummaries ?? [], this.columns < 60,
			);
			this.reviewSummary.content = summary.title;
			this.reviewAlert.content = summary.alert;
			this.reviewAlert.visible = summary.alert !== "";
		} else {
			this.reviewAlert.visible = false;
		}

		this.composer.visible = !approving;

		const blocked: boolean = approving || switching || this.picker.view.visible || this.review.view.visible ||
			this.preview.view.visible || choice !== undefined;
		if (this.inputBlocked !== blocked) {
			this.clearConfirmation();
			this.inputBlocked = blocked;
			this.editor.focusable = !blocked;
			if (blocked) {
				this.editor.blur();
			} else {
				this.focusEditor();
			}
		}

		this.terminal.setBlocked(blocked || state.planning === true);
	}

	/**
	 * 对话、审阅和阅读器共享宽度预算，独占请求暂时挂起右栏
	 * @param state 提供工作树和验证状态的快照
	 * @param canReview 是否允许本地浏览操作
	 */
	private updateReadingPanels(state: ITerminalState, canReview: boolean): void {
		const split: boolean = canReview && this.renderer.width >= 120 &&
			(this.preview.active || this.review.showingChanges);
		const available: number = Math.max(1, this.renderer.width - 2);
		const panel: number = split ? Math.ceil((available - 3) / 2) : available;
		this.preview.update(panel, this.renderer.height, canReview);
		this.review.update({
			review: state.review, root: state.workspaceRoot, allowed: canReview && !this.preview.active,
			canRerun: !this.busy && state.sessionReadOnly !== true && state.planning !== true &&
				this.controller.rerunVerification !== undefined,
			canStop: state.sessionReadOnly !== true && this.controller.stopVerificationJob !== undefined,
			columns: panel, height: this.renderer.height,
		});
		this.divider.visible = split;
		this.layout.visible = split || (!this.preview.view.visible && !this.review.view.visible &&
			!this.settings.view.visible);
		if (this.layout.visible) {
			// 单面板期间不以隐藏后的零宽重排对话，返回时才恢复原文锚点
			this.resizeConversation(split ? available - 3 - panel : Math.max(1, this.renderer.width - 4));
		}
	}

	/**
	 * 为当前操作分配底部槽位，保留编辑器、状态和少量内容区行高
	 * @param state 控制器提供的当前状态
	 */
	private updateDock(state: ITerminalState): void {
		const terminalRows: number = this.terminal.view.visible ? this.terminal.view.height : 0;
		this.dockRows = Math.max(1, this.renderer.height - terminalRows - this.composerHeight - 5);
		this.guide.resize(this.columns, this.dockRows);
		this.picker.resize(this.renderer.height - this.composerHeight - 2, this.columns);
		this.choice.resize(this.renderer.height - this.composerHeight - 5, this.columns);
		this.filePicker.resize(this.dockRows);
		this.commandMenu.visible = !this.inputBlocked && !this.terminal.focused && !this.filePicker.view.visible
			&& this.matches.length > 0;
		if (this.commandMenu.visible) {
			this.renderCommandMenu();
		}

		this.guide.show(!this.inputBlocked && !this.terminal.focused && !this.commandMenu.visible
			&& !this.filePicker.view.visible
			? this.guidePage : undefined, state, tokenLine(state.usage, state.contextWindow));
		this.dock.visible = this.approval.visible || this.picker.view.visible || this.choice.view.visible ||
			this.commandMenu.visible
			|| this.filePicker.view.visible
			|| this.guide.view.visible;
	}

	/** 当前对话导航能否接收工具操作，保证提示和实际路由一致 */
	private get conversationActive(): boolean {
		return !this.inputBlocked && !this.terminal.focused && !this.dock.visible;
	}

	/** 面板和工具获得操作焦点后，草稿仍保留在同一个原生编辑器中 */
	private updateFocus(): void {
		this.transcript.setInteractive(this.conversationActive);
		this.toolsActive = this.conversationActive && this.transcript.browsingTools;
		const active: boolean = this.conversationActive && !this.toolsActive;
		if (this.composerActive === active) {
			return;
		}

		this.composerActive = active;
		this.footerText = "";
		const theme: ITerminalTheme = this.theme;
		this.composer.backgroundColor = active ? theme.composer : theme.quiet;
		this.marker.fg = active ? theme.composerMarker : theme.quietText;
		this.editor.backgroundColor = theme.quiet;
		this.editor.focusedBackgroundColor = active ? theme.composer : theme.quiet;
		this.editor.focusedTextColor = active ? theme.composerText : theme.quietText;
		const prompt: string = this.columns >= 50 ? "Ask nca about your project" : "Ask nca";
		this.editor.placeholder = active ? t`${prompt} · ${fg(theme.composerMarker)("/")} for commands` : "";
	}

	/**
	 * 按可用宽度分配模型、权限、目录与会话标识
	 * @param state 控制器提供的当前状态
	 * @param showStatus 当前视图是否保留底栏
	 */
	private updateIdentity(state: ITerminalState, showStatus: boolean): void {
		const contextUsed: number | undefined = state.usage?.contextTokens;
		const context: string = this.columns >= 64 && contextUsed !== undefined
			&& state.contextWindow !== undefined && state.contextWindow > 0
			? ` · Context ${String(Math.round(100 * contextUsed / state.contextWindow))}% used` : "";
		const effort: string = state.reasoningEffort === undefined ? "" : ` ${state.reasoningEffort}`;
		const scope: string = state.planning === true ? "Plan（只读）" : !state.executionAvailable ? "本地不可用"
			: state.scope === "workspace" ? "工作区" : "宿主";
		const widthMethod: RenderContext["widthMethod"] = this.layout.ctx.widthMethod;
		const identity: string = state.sessionId === undefined || this.columns < 90 ? "" :
			` · #${state.sessionId.slice(0, 8)}`;
		const available: number = this.columns - measureEditText(` · ${scope} · ${context}${identity}`, { widthMethod });
		const model: string = shortenTerminalPath(state.model + effort, Math.max(1, available - 10), widthMethod);
		const directory: string = shortenTerminalPath(displayDirectory(state.workspaceRoot),
			available - measureEditText(model, { widthMethod }), widthMethod);
		const footer: string = this.welcome.root.visible ? "" : `${model} · ${scope} · ${directory}${identity}${context}`;
		this.footer.visible = showStatus && footer !== "";
		if (footer !== this.footerText) {
			this.footerText = footer;
			const theme: ITerminalTheme = this.theme;
			const permission: ReturnType<typeof fg> = fg(scope === "宿主" ? theme.error : theme.text);
			const workspace: TextChunk = fg(theme.code)(directory);
			const session: TextChunk = fg(theme.bullet)(identity);
			this.footer.content = this.composerActive === true
				? t`${fg(theme.heading)(model)} · ${permission(scope)} · ${workspace}${session}${context}`
				: footer;
		}
	}

	/**
	 * 根据按键归属展示当前动作与本地运行状态
	 * @param state 控制器提供的当前状态
	 */
	private updateStatus(state: ITerminalState): void {
		this.updateFocus();
		const showStatus: boolean = this.composer.visible && !this.picker.view.visible && !this.choice.view.visible;
		this.updateIdentity(state, showStatus);
		const lines: string[] = [];
		if (this.referenceError !== undefined) {
			lines.push(safeTerminalText(this.referenceError));
		} else if (this.preparingReferences !== undefined) {
			lines.push("正在核对文件引用…");
		}

		if (this.divider.visible) {
			lines.push(this.preview.active ? "文件阅读中 · Esc 返回" : "审阅中 · Esc 返回");
		} else if (state.sessionSwitching === true) {
			lines.push("正在切换会话…");
		} else if (this.confirmation !== undefined) {
			lines.push(confirmationHint[this.confirmation]);
		} else if (this.terminal.focused) {
			lines.push("F6 返回对话 · F7 切换作业");
		} else if (this.guide.view.visible) {
			lines.push(this.guidePage === "help" ? "PgUp/PgDn · ? / Esc 关闭" : "PgUp/PgDn · Esc 关闭");
		} else if (this.commandMenu.visible) {
			lines.push("↑/↓ 选择 · Tab 补全 · Enter 执行 · Esc 返回");
		} else if (this.toolsActive) {
			lines.push("Alt+↑/↓ 定位 · Alt+Enter 详情 · Esc 返回");
		} else if (state.sessionReadOnly === true) {
			lines.push("会话只读 · /new 新建 · /resume 切换");
		} else if (state.checkStatus !== undefined) {
			lines.push(`${state.checkStatus} · Ctrl+C 取消`);
		} else if (state.reviewRunning === true) {
			lines.push("正在重新验证 · Ctrl+C 取消");
		} else if (state.streamingText !== undefined) {
			const unsent: string = this.editor.plainText.trim() === "" ? "运行中" : "Draft not sent";
			lines.push(`${unsent} · Esc ×2 中断 · Ctrl+C 取消`);
		} else if (this.terminal.hasJobs) {
			lines.push("F6 去交互终端 · F7 切换作业");
		}

		if (state.sessionNotice !== undefined) {
			lines.push(safeTerminalText(state.sessionNotice));
		}

		if (lines.length < 2 && state.modelError !== undefined) {
			lines.push(safeTerminalText(state.modelError));
		} else if (lines.length < 2 && state.planBlocked === true && !this.choice.view.visible) {
			lines.push("Plan · 用 /plan 返回提问或计划");
		} else if (lines.length < 2 && state.planning === true && this.welcome.root.visible) {
			lines.push("Plan（只读）· 输入规划目标 · /plan exit 退出");
		}

		if (state.permissionStatus !== undefined) {
			lines.push(safeTerminalText(state.permissionStatus));
		}

		if (lines.length < 2 && !this.terminal.focused) {
			this.appendActivity(lines, state);
		}

		if (lines.length === 0 && !this.commandMenu.visible && this.editor.plainText === "") {
			lines.push(this.welcome.root.visible ? "? for shortcuts · Ctrl+C ×2 退出" : "? for shortcuts");
		}

		const activity: string = lines.join("\n");
		this.activity.visible = showStatus && activity !== "";
		if (activity !== this.activityText) {
			this.activityText = activity;
			this.activity.content = activity;
		}
	}

	/**
	 * 在不覆盖交互提示的前提下展示批准计划或当前后台工作
	 * @param lines 已排入的状态提示
	 * @param state 当前会话状态
	 */
	private appendActivity(lines: string[], state: ITerminalState): void {
		if (state.progress !== undefined) {
			lines.push(safeTerminalText(state.progress));
		} else {
			for (const job of state.jobs) {
				if (job.status === "running" || job.status === "stopping") {
					const title: string = safeTerminalText(job.description).replace(/\s+/gu, " ");
					lines.push(`作业 · ${job.status === "running" ? "运行中" : "回收中"} · ${title}`);
					break;
				}
			}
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
		// 原生 content-changed 通知可能晚于同一批输入中的 Enter，只有文字变化才使确认失效
		if (this.draftText !== this.editor.plainText) {
			this.transcript.leaveTools();
			this.draftText = this.editor.plainText;
			this.draftRevision++;
			this.submittingInput?.abort();
			this.submittingInput = undefined;
			this.clearConfirmation();
			this.cancelReferencePreparation();
			this.referenceError = undefined;
		}

		if (this.fileAnchor !== undefined && this.fileAnchor.text !== this.editor.plainText) {
			this.closeFilePicker();
		}

		this.resizeComposer();
		this.updateCommandMatches();
		const state: ITerminalState = this.controller.snapshot();
		this.updateDock(state);
		this.updateStatus(state);
	}

	/** 根据当前草稿更新可用的命令建议 */
	private updateCommandMatches(): boolean {
		const input: string = this.editor.plainText;
		if (input === this.commandInput) {
			return false;
		}

		this.commandInput = input;
		this.matches = commandMatches(input);
		this.commandIndex = 0;
		if (this.matches.length > 0) {
			this.guidePage = undefined;
		}

		return true;
	}

	/** 绘制命令建议和当前高亮选项 */
	private renderCommandMenu(): void {
		const visibleRows: number = Math.min(10, this.dockRows);
		const first: number = Math.max(0, Math.min(this.commandIndex - visibleRows + 1,
			this.matches.length - visibleRows));
		for (const [index, row] of this.commandRows.entries()) {
			const name: TTerminalCommand | undefined = index < visibleRows ? this.matches[first + index] : undefined;
			row.visible = name !== undefined;
			if (name !== undefined) {
				const selected: boolean = first + index === this.commandIndex;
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
	}

	/** 只有全局输入恢复且界面存活时才恢复编辑器焦点 */
	private focusEditor(): void {
		if (!this.disposed && !this.renderer.isDestroyed && !this.inputBlocked) {
			this.editor.focus();
		}
	}

	/** 取消与已修改草稿或已切换会话绑定的读取 */
	private cancelReferencePreparation(): void {
		this.preparingReferences?.abort();
		this.preparingReferences = undefined;
	}

	/** 关闭文件选择器，保留用户当前的原稿和光标 */
	private closeFilePicker(): void {
		this.fileAnchor = undefined;
		this.filePicker.close();
	}

	/**
	 * 在光标处开始选择文件，关闭时保留普通 @ 字符
	 * @param key 用户输入的字符
	 */
	private openFilePicker(key: KeyEvent): boolean {
		if (key.sequence !== "@" || key.ctrl || extraModifiers(key) || !freshPress(key) || this.inputBlocked) {
			return false;
		}

		const offset: number = this.editor.editBuffer.cellOffsetToStringIndex(this.editor.cursorOffset);
		const previous: string = this.editor.plainText.slice(Math.max(0, offset - 1), offset);
		if (/[\w.-]/u.test(previous)) {
			return false;
		}

		this.editor.insertText("@");
		this.fileAnchor = { text: this.editor.plainText, cursor: this.editor.cursorOffset };
		this.guidePage = undefined;
		this.filePicker.open();
		this.refresh();
		return true;
	}

	/**
	 * 用确认的引用替换光标处刚输入的 @，其余原稿原样保留
	 * @param reference 选择器返回的可编辑引用
	 */
	private insertFileReference(reference: string): void {
		const anchor: IDraft | undefined = this.fileAnchor;
		this.closeFilePicker();
		if (anchor !== undefined && this.editor.plainText === anchor.text) {
			const offset: number = this.editor.editBuffer.cellOffsetToStringIndex(anchor.cursor);
			const suffix: string = /^[\w-]/u.test(anchor.text.slice(offset)) ? " " : "";
			this.editor.setSelection(anchor.cursor - 1, anchor.cursor);
			this.editor.insertText(reference + suffix);
		}

		this.refresh();
	}

	/**
	 * 冻结输入的归属与修订，只清除已接纳且仍在编辑器中的那一版
	 * @param prompt 按下 Enter 时的完整原稿
	 * @param state 同一时刻的会话与模型状态
	 */
	private async submitModelInput(prompt: string, state: ITerminalState): Promise<void> {
		const preparation: AbortController = new AbortController();
		const revision: number = this.draftRevision;
		const cursor: number = this.editor.cursorOffset;
		const input: IModelInput = {
			inputId: randomUUID(), prompt, sessionId: state.sessionId, workspaceRoot: state.workspaceRoot,
			modelRevision: state.modelRevision ?? 0, planning: state.planning === true, signal: preparation.signal,
		};
		this.referenceError = undefined;
		try {
			let references: IFileReferenceInput | undefined;
			if (hasFileReferences(prompt) || state.contextWindow !== undefined) {
				this.preparingReferences = preparation;
				this.refresh();
				references = await this.controller.prepareFileReferences(prompt, preparation.signal);
				const current: ITerminalState = this.controller.snapshot();
				if (preparation.signal.aborted || revision !== this.draftRevision || prompt !== this.editor.plainText ||
					cursor !== this.editor.cursorOffset || state.sessionId !== current.sessionId ||
					state.workspaceRoot !== current.workspaceRoot || state.modelRevision !== current.modelRevision ||
					state.planning !== current.planning || this.inputBlocked || current.streamingText !== undefined ||
					current.reviewRunning === true || current.sessionReadOnly === true || current.modelError !== undefined ||
					current.planBlocked === true || current.exitRequested) {
					return;
				}

				this.preparingReferences = undefined;
			}

			// 首次发送可能需要先建立会话日志，期间不能让会话刷新提前清除草稿
			this.submittingInput = preparation;
			const decision: TInputDecision = await this.controller.submitInput({ ...input, references });
			if (preparation.signal.aborted || decision.inputId !== input.inputId || revision !== this.draftRevision ||
				prompt !== this.editor.plainText) {
				return;
			}

			if (decision.status === "started") {
				this.submittingInput = undefined;
				this.clearDraft();
			} else {
				this.referenceError = decision.reason;
			}
		} catch (error) {
			if (!preparation.signal.aborted && revision === this.draftRevision) {
				this.referenceError = error instanceof Error ? error.message : "无法发送当前输入。";
			}
		} finally {
			if (this.preparingReferences === preparation) {
				this.preparingReferences = undefined;
			}

			if (this.submittingInput === preparation) {
				this.submittingInput = undefined;
			}

			this.refresh();
		}
	}

	/** 消费本地命令或已确认的原稿，退出历史导航 */
	private clearDraft(): void {
		this.guidePage = undefined;
		this.editor.setText("");
		this.updateDraft();
		this.historyIndex = undefined;
		this.unsent = undefined;
	}

	/** 保留忙碌期间的草稿，除非用户提交的是本地指令 */
	private submitDraft(): void {
		const draft: string = this.editor.plainText;
		if (this.draftText !== draft) {
			this.updateDraft();
		}

		const state: ITerminalState = this.controller.snapshot();
		if (draft.trim() === "" || this.inputBlocked) {
			return;
		}

		const command: ReturnType<typeof parseTerminalCommand> = parseTerminalCommand(draft);
		const action: TTerminalAction | undefined = command?.action;
		if (action === "review" || action === "diff") {
			this.editor.setText("");
			this.updateDraft();
			this.openReview(action === "diff" ? "changes" : "verification");
			return;
		}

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

		if (command !== undefined && action !== "verify") {
			this.clearDraft();
			void this.controller.submit(draft);
			return;
		}

		if (state.streamingText !== undefined || state.reviewRunning === true || state.sessionReadOnly === true ||
			state.modelError !== undefined || state.planBlocked === true || this.preparingReferences !== undefined ||
			this.submittingInput !== undefined) {
			return;
		}

		void this.submitModelInput(draft, state);
	}

	/**
	 * 打开一个审阅入口，保留由对话链接打开时的草稿和光标
	 * @param view 要直接显示的视图
	 */
	private openReview(view: TReviewView): void {
		this.closeFilePicker();
		this.cancelReferencePreparation();
		this.guidePage = undefined;
		this.review.open(view);
		void this.controller.refreshChecks?.();
		this.refresh();
	}

	/**
	 * 从助手正文的项目链接直接进入阅读，不经过草稿输入
	 * @param path 已解码的本地链接目标
	 */
	private previewLink(path: string): void {
		if (this.conversationActive) {
			this.openLinks([path]);
		}
	}

	/**
	 * 通过鼠标或键盘打开本次选中的链接，保持正在编辑的原稿
	 * @param paths 打开时固定的对话文件链接
	 */
	private openLinks(paths: readonly string[]): void {
		if (paths.length === 0) {
			this.referenceError = "当前对话中没有可预览的项目文件链接";
		} else {
			this.referenceError = undefined;
			this.cancelReferencePreparation();
			this.preview.open(paths);
		}

		this.refresh();
	}

	/**
	 * 暂时挂起工作树面板，阅读已选中的真实文件
	 * @param path Git 条目中的绝对文件路径
	 * @param workspace 列表对应的工作树身份
	 */
	private previewChange(path: string, workspace: ISessionWorkspace): void {
		this.preview.open([path], workspace);
		this.refresh();
	}

	/** 只退出阅读层，原审阅面板或对话恢复键盘归属 */
	private returnFromPreview(): void {
		this.preview.close();
		this.refresh();
	}

	/**
	 * 用鼠标链接进入和斜杠命令相同的工作区
	 * @param view 用户点击的入口
	 * @param event 宿主收到的点击
	 */
	private clickReview(view: TReviewView, event: MouseEvent): void {
		if (event.button === 0 && this.conversationActive && this.reviewLinks.visible) {
			event.stopPropagation();
			this.openReview(view);
		}
	}

	/** 固定鼠标按下时的轮次，不能误开切换后的记录 */
	private reviewIdentity(): string | undefined {
		return this.controller.snapshot().review?.current?.id;
	}

	/** 返回来自审阅工作区的原对话 */
	private returnFromReview(): void {
		this.closePanel();
	}

	/**
	 * 把批注追加成普通草稿，正式发送仍由对话输入区处理
	 * @param text 带 Git 版本坐标的用户批注
	 */
	private acceptReviewDraft(text: string): void {
		this.closePanel();
		this.editor.gotoBufferEnd();
		this.editor.insertText((this.editor.plainText === "" ? "" : "\n\n") + text);
		this.updateDraft();
	}

	/**
	 * 松开鼠标和按下回车均需核对原会话仍在列表中
	 * @param id 用户确认的完整会话标识
	 */
	private resumeFromList(id: string): void {
		const state: ITerminalState = this.controller.snapshot();
		if (state.approval !== undefined || state.sessionSwitching === true || !this.picker.view.visible) {
			return;
		}

		for (const item of state.sessionPicker ?? []) {
			if (item.id === id) {
				void this.controller.submit(`/resume ${id}`);
				return;
			}
		}
	}

	/**
	 * 仅对仍在屏幕上的项目列表提交鼠标选择
	 * @param id 项目选择请求标识
	 * @param index 已按项目路径重新定位的行号
	 */
	private chooseProject(id: string, index: number): void {
		const state: ITerminalState = this.controller.snapshot();
		if (id === this.paintedChoiceId && id === state.choice?.id && this.choice.view.visible && index >= 0 &&
			state.approval === undefined && state.sessionSwitching !== true) {
			void this.controller.choose?.(id, index);
		}
	}

	/**
	 * 会话列表独占键盘，选择项使用完整 ID 请求控制器恢复
	 * @param key 当前真实按键
	 */
	private pickerKey(key: KeyEvent): void {
		consume(key);
		if (!plainKey(key)) {
			return;
		}

		if (key.name === "up" || key.name === "down" || key.name === "pageup" || key.name === "pagedown") {
			this.picker.move(key.name === "up" || key.name === "pageup" ? -1 : 1,
				key.name === "pageup" || key.name === "pagedown");
		} else if (key.name === "return" && freshPress(key)) {
			const id: string | undefined = this.picker.selected?.id;
			if (id !== undefined) {
				this.resumeFromList(id);
			}
		} else if (key.name === "u" && freshPress(key)) {
			const selected: TerminalSessionPicker["selected"] = this.picker.selected;
			if (selected?.archived === true) {
				void this.controller.unarchiveSession?.(selected.id);
			}
		}
	}

	/**
	 * 只从已绘制的本地卡片接收确认，普通文本交给卡片编辑器
	 * @param key 当前终端按键
	 * @param escape 用户是否要求关闭面板或返回选项
	 */
	private choiceKey(key: KeyEvent, escape: boolean): void {
		const id: string | undefined = this.choice.id;
		const enter: boolean = key.name === "return" && plainKey(key);
		if (this.choice.editing && !(escape || enter)) {
			return;
		}

		consume(key);
		if (id === undefined || !freshPress(key)) {
			return;
		}

		if (escape) {
			if (this.choice.editing) {
				this.choice.closeEditor();
			} else {
				this.controller.dismissChoice?.(id);
			}

			return;
		}

		if (id !== this.paintedChoiceId || !plainKey(key)) {
			return;
		}

		if (enter) {
			if (this.choice.selected >= 0 && !this.choice.startEditor() &&
				(!this.choice.editing || this.choice.answer.trim() !== "")) {
				void this.controller.choose?.(id, this.choice.selected, this.choice.editing ? this.choice.answer : undefined);
			}
		} else if (key.name === "up" || key.name === "down") {
			this.choice.move(key.name === "up" ? -1 : 1);
		} else if (key.name === "pageup" || key.name === "pagedown") {
			this.choice.scroll(key.name === "pageup" ? -1 : 1);
		}
	}

	/**
	 * 在设置内处理列表、筛选及提交，不改动对话草稿
	 * @param key 当前终端按键
	 * @param escape 用户要求返回页面或关闭设置
	 */
	private settingsKey(key: KeyEvent, escape: boolean): void {
		const enter: boolean = key.name === "return" && plainKey(key);
		if (this.settings.editing && !(escape || enter)) {
			if (this.settings.secretEditing) {
				this.settingsSecretKey(key);
			}

			return;
		}

		consume(key);
		const id: string | undefined = this.settings.id;
		if (id === undefined) {
			return;
		}

		if (escape && freshPress(key)) {
			if (!this.settings.clearFilter()) {
				this.controller.dismissChoice?.(id);
			}

			return;
		}

		if (id !== this.paintedChoiceId || this.settings.filterKey(key) || key.eventType !== "press") {
			return;
		}

		if (enter && freshPress(key)) {
			const selected: number | undefined = this.settings.selected;
			if (selected !== undefined) {
				void this.controller.choose?.(id, selected, this.settings.editing ? this.settings.takeAnswer() : undefined);
			}
		} else if ((key.name === "pageup" || key.name === "pagedown") && controlKey(key, key.name)) {
			this.settings.scrollDetail(key.name === "pageup" ? -1 : 1);
		} else if (plainKey(key) && !this.settings.editing) {
			if (key.name === "up" || key.name === "down") {
				this.settings.move(key.name === "up" ? -1 : 1, false);
			} else if (key.name === "pageup" || key.name === "pagedown") {
				this.settings.move(key.name === "pageup" ? -1 : 1, true);
			}
		}
	}

	/**
	 * 只给凭据缓冲传入按键文字，阻止它进入聊天和普通文本编辑器
	 * @param key 等待凭据输入时捕获的键盘按键
	 */
	private settingsSecretKey(key: KeyEvent): void {
		consume(key);
		if (key.eventType !== "press" || key.ctrl || extraModifiers(key)) {
			return;
		}

		if (key.name === "backspace") {
			this.settings.deleteSecretCharacter();
		} else if (key.sequence.length === 1) {
			this.settings.appendSecret(key.sequence);
		}
	}

	/**
	 * 在审阅中处理范围、详情和用户主动触发的操作
	 * @param key 当前终端解析的按键
	 * @param state 最新会话和执行状态
	 * @param escape 是否在请求关闭当前面板
	 * @param interrupt 是否在请求取消正在进行的操作
	 */
	private reviewKey(key: KeyEvent, state: ITerminalState, escape: boolean, interrupt: boolean): void {
		if (interrupt && freshPress(key) && (state.streamingText !== undefined || state.reviewRunning === true)) {
			consume(key);
			this.controller.cancelTurn();
			return;
		}

		if (this.review.editing && !(escape || interrupt || (plainKey(key) && key.name === "return"))) {
			// 普通输入、光标和多行编辑仍由就地编辑器处理
			return;
		}

		consume(key);
		if (escape || interrupt) {
			this.review.key("escape", freshPress(key));
		} else if (plainKey(key) || (key.name === "tab" && !key.ctrl && !extraModifiers(key))) {
			this.review.key(key.name, freshPress(key));
		}
	}

	/**
	 * 发起已确认的验证重跑
	 * @param evidence 用户确认的原始证据
	 */
	private startReviewVerification(evidence: IVerificationEvidence): void {
		void this.runReviewVerification(evidence);
	}

	/**
	 * 停止验证记录对应的活动作业
	 * @param jobId 执行会话交回的作业 ID
	 */
	private stopReviewVerification(jobId: string): void {
		const result: string | undefined = this.controller.stopVerificationJob?.(jobId);
		if (result !== undefined) {
			this.review.report(result);
		}
	}

	/**
	 * 让审阅和阅读器使用相同的宿主操作与真实回执
	 * @param action 用户主动选择的操作
	 * @param root 工作树或普通项目根目录
	 * @param path 文件的实际绝对路径
	 */
	private fileAction(action: "open" | "copy", root: string, path: string): Promise<string> {
		return action === "open" ? openReviewInVSCode(root, path) : copyReviewPath(this.renderer, path);
	}

	/**
	 * 提交用户已确认的验证操作，由控制器处理真实执行和权限
	 * @param evidence 确认页对应的原始证据
	 */
	private async runReviewVerification(evidence: IVerificationEvidence): Promise<void> {
		try {
			await this.controller.rerunVerification?.(evidence.turnId, evidence.operationId);
		} catch (error) {
			this.review.report(error instanceof Error ? error.message : "无法重新运行该验证。");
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
	 * @param cancel 是否按下当前请求的取消键
	 */
	private approvalKey(key: KeyEvent, approval: IApprovalView, cancel: boolean): void {
		consume(key);
		if (this.paintedApprovalId !== approval.id || !freshPress(key)) {
			return;
		}

		if (cancel) {
			this.controller.cancelTurn();
			return;
		}

		if (!plainKey(key)) {
			return;
		}

		if (key.name === "left" || key.name === "up" || key.name === "right" || key.name === "down") {
			const next: number = key.name === "right" || key.name === "down" ? 1 : -1;
			this.approvalChoice = (this.approvalChoice + next + choices.length) % choices.length;
			this.showApprovalChoice();
		} else if (key.name === "return") {
			const choice: IApprovalChoice | undefined = choices[this.approvalChoice];
			if (choice !== undefined) {
				this.controller.decideApproval(approval.id, choice.decision);
			}
		} else if (key.name === "pageup" || key.name === "pagedown") {
			this.approvalScroll.scrollBy(key.name === "pageup" ? -1 : 1, "viewport");
		}
	}

	/**
	 * 对话与 PTY 之前，按阅读器、审阅的顺序分派按键
	 * @param key 终端解析后的按键
	 * @param state 当前会话状态
	 * @param escape 是否为普通 Esc
	 * @param interrupt 是否为 Ctrl+C
	 */
	private readingKey(key: KeyEvent, state: ITerminalState, escape: boolean, interrupt: boolean): boolean {
		if (this.preview.focused !== undefined) {
			consume(key);
			if (interrupt && freshPress(key)) {
				if (state.streamingText !== undefined || state.reviewRunning === true) {
					this.controller.cancelTurn();
				} else {
					this.returnFromPreview();
				}
			} else if (plainKey(key) && key.name === "f4" && freshPress(key)) {
				this.preview.next();
			} else {
				this.preview.focused.key(key);
			}

			return true;
		}

		if (this.review.view.visible) {
			this.reviewKey(key, state, escape, interrupt);
			if (key.name === "tab") {
				this.refresh();
			}

			return true;
		}

		return false;
	}

	/** 关闭当前面板并保留草稿及光标 */
	private closePanel(): boolean {
		if (this.picker.view.visible) {
			this.controller.dismissSessionPicker();
		} else if (this.review.view.visible) {
			this.review.close();
		} else if (this.commandMenu.visible) {
			this.matches = [];
		} else if (this.guide.view.visible) {
			this.guidePage = undefined;
		} else {
			return false;
		}

		this.clearConfirmation();
		this.refresh();
		return true;
	}

	/** 清除未完成的双击确认和超时回调 */
	private clearConfirmation(): void {
		clearTimeout(this.confirmationTimer);
		this.confirmationTimer = undefined;
		this.confirmation = undefined;
		this.confirmationDeadline = 0;
	}

	/** 焦点变化或超时后移除确认文字 */
	private readonly onFocusChange: () => void = (): void => {
		if (this.confirmation !== undefined) {
			this.clearConfirmation();
			this.updateStatus(this.controller.snapshot());
		}
	};

	/**
	 * 在交互上下文稳定的时间窗口内接受第二次独立按键
	 * @param action 本次按键尝试确认的操作
	 */
	private confirm(action: TConfirmation): boolean {
		const now: number = performance.now();
		const confirmed: boolean = this.confirmation === action && now <= this.confirmationDeadline;
		this.clearConfirmation();
		if (!confirmed) {
			const windowMs: number = action === "interrupt" ? 500 : 2000;
			this.confirmation = action;
			this.confirmationDeadline = now + windowMs;
			this.confirmationTimer = setTimeout(this.onFocusChange, windowMs);
			this.confirmationTimer.unref();
		}

		this.updateStatus(this.controller.snapshot());
		return confirmed;
	}

	/**
	 * 优先关闭面板或详情，只有连续两次 Esc 才中止当前轮次
	 * @param busy 当前是否有正在运行的模型轮次
	 */
	private handleEscape(busy: boolean): void {
		if (this.closePanel()) {
			return;
		}

		if (this.transcript.closeDetails() || this.transcript.browsingTools) {
			this.transcript.leaveTools();
			this.clearConfirmation();
			this.updateStatus(this.controller.snapshot());
		} else if (busy && this.confirm("interrupt")) {
			this.controller.cancelTurn();
		}
	}

	/**
	 * 忙碌时直接取消轮次，空闲时根据面板及草稿状态处理 Ctrl+C
	 * @param busy 当前是否有正在运行的模型轮次
	 */
	private handleInterrupt(busy: boolean): void {
		if (busy) {
			this.clearConfirmation();
			this.controller.cancelTurn();
		} else if (!this.closePanel()) {
			if (this.editor.plainText !== "") {
				this.historyIndex = undefined;
				this.unsent = undefined;
				this.editor.setText("");
				this.updateDraft();
			} else if (this.confirm("quit")) {
				this.controller.requestExit();
			}
		}
	}

	/**
	 * 先处理应用快捷键，再把普通按键交给当前焦点组件
	 * @param key 终端解析的按键
	 */
	private readonly onKey: (key: KeyEvent) => void = (key: KeyEvent): void => {
		const interrupt: boolean = controlKey(key, "c");
		const escape: boolean = key.name === "escape" && plainKey(key);
		const state: ITerminalState = this.controller.snapshot();
		if (state.approval !== undefined) {
			this.approvalKeys.add(key.name);
		} else if (freshPress(key)) {
			this.approvalKeys.delete(key.name);
		}

		// 底层编辑器或 PTY 恢复后不能接收上一层长按的键
		if (!freshPress(key) && (this.approvalKeys.has(key.name) || key.name === "return" || escape || interrupt)) {
			consume(key);
			return;
		}

		if ((this.confirmation === "interrupt" && !escape) || (this.confirmation === "quit" && !interrupt)) {
			this.onFocusChange();
		}

		if (state.approval !== undefined) {
			this.approvalKey(key, state.approval, escape || interrupt);
			return;
		}

		if (state.sessionSwitching === true) {
			consume(key);
			return;
		}

		if (this.settings.view.visible) {
			this.settingsKey(key, escape || interrupt);
			return;
		}

		if (this.choice.view.visible) {
			this.choiceKey(key, escape || interrupt);
			return;
		}

		if (this.picker.view.visible && this.picker.handleFilterKey(key)) {
			consume(key);
			return;
		}

		if (this.readingKey(key, state, escape, interrupt)) {
			return;
		}

		if ((escape || interrupt) && this.preparingReferences !== undefined) {
			consume(key);
			if (freshPress(key)) {
				this.cancelReferencePreparation();
				this.refresh();
			}

			return;
		}

		if (this.filePicker.view.visible) {
			consume(key);
			if (escape || interrupt) {
				if (freshPress(key)) {
					this.closeFilePicker();
					this.refresh();
				}
			} else {
				const reference: string | undefined = this.filePicker.handleKey(key);
				if (reference !== undefined) {
					this.insertFileReference(reference);
				}
			}

			return;
		}

		if (!this.picker.view.visible && plainKey(key) && (key.name === "f6" || key.name === "f7")) {
			consume(key);
			if (freshPress(key) && state.planning !== true) {
				const focused: boolean = key.name === "f6" ? this.terminal.toggleFocus() : this.terminal.focusNext();
				if (!focused) {
					this.focusEditor();
				}

				this.refresh();
			}

			return;
		}

		if (this.terminal.focused) {
			return;
		}

		// 同一批终端输入可能在编辑器内容通知前已经带来了 Enter 或 Esc
		if (!this.inputBlocked && this.updateCommandMatches()) {
			this.updateDock(state);
		}

		if (escape || interrupt) {
			consume(key);
			if (freshPress(key)) {
				const busy: boolean = state.streamingText !== undefined || state.reviewRunning === true;
				if (escape) {
					this.handleEscape(busy);
				} else {
					this.handleInterrupt(busy);
				}
			}

			return;
		}

		if (this.picker.view.visible) {
			this.pickerKey(key);
		} else {
			this.composerKey(key);
		}
	};

	/**
	 * 处理编辑区、命令菜单和工具时间线共用的快捷键
	 * @param key 终端解析的按键
	 */
	private composerKey(key: KeyEvent): void {
		if (this.conversationActive && plainKey(key) && key.name === "f4") {
			consume(key);
			if (freshPress(key)) {
				this.openLinks(this.transcript.fileLinks());
			}

			return;
		}

		if (this.openFilePicker(key)) {
			consume(key);
			return;
		}

		if (key.name === "/" && plainKey(key) && this.editor.plainText === "") {
			consume(key);
			this.editor.setText("/");
			this.editor.gotoBufferEnd();
			this.updateDraft();
			return;
		}

		if (this.commandMenu.visible && this.handleMenuKey(key)) {
			return;
		}

		if (key.sequence === "?" && !key.ctrl && !extraModifiers(key) && this.editor.plainText === "") {
			consume(key);
			if (freshPress(key)) {
				this.toggleHelp();
			}
		} else if (this.conversationActive && controlKey(key, "o") && this.editor.plainText === "") {
			consume(key);
			if (freshPress(key)) {
				this.transcript.toggleLatestTurnDetails();
			}
		} else if ((key.meta || key.option) && (key.name === "up" || key.name === "down")) {
			consume(key);
			if (!this.guide.view.visible) {
				this.transcript.selectTool(key.name === "up" ? -1 : 1);
				this.updateStatus(this.controller.snapshot());
			}
		} else if ((key.meta || key.option) && key.name === "return") {
			consume(key);
			// Alt+Enter 始终由本地处理，不能落到编辑器作为发送按键
			if (!this.guide.view.visible) {
				this.transcript.toggleSelected();
				this.updateStatus(this.controller.snapshot());
			}
		} else if (this.conversationActive && key.ctrl && key.name === "end" && this.transcript.scrollToBottom()) {
			consume(key);
		} else if (key.name === "pageup" || key.name === "pagedown") {
			consume(key);
			const activeView: ScrollBoxRenderable = this.guide.view.visible ? this.guide.view : this.transcript.view;
			activeView.scrollBy(key.name === "pageup" ? -1 : 1, "viewport");
		} else if (plainKey(key) && (key.name === "up" || key.name === "down")) {
			if (this.browseHistory(key.name === "up" ? -1 : 1)) {
				consume(key);
			}
		}
	}

	/**
	 * 处理命令菜单的导航和选择，其余输入继续交给编辑器
	 * @param key 最新终端键盘事件
	 */
	private handleMenuKey(key: KeyEvent): boolean {
		if (!plainKey(key)) {
			return false;
		}

		if (key.name === "up" || key.name === "down") {
			const shift: number = key.name === "up" ? -1 : 1;
			this.commandIndex = (this.commandIndex + this.matches.length + shift) % this.matches.length;
			this.renderCommandMenu();
		} else if (key.name === "return" || key.name === "tab") {
			const selected: TTerminalCommand | undefined = this.matches[this.commandIndex];
			if (selected !== undefined && freshPress(key)) {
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
		if (this.approvalKeys.delete(key.name) || this.inputBlocked ||
			(plainKey(key) && (key.name === "f6" || key.name === "f7"))) {
			consume(key);
		}
	};

	/**
	 * 独占输入期间粘贴不能进入编辑器或 PTY
	 * @param paste 粘贴事件
	 */
	private readonly onPaste: (paste: PasteEvent) => void = (paste: PasteEvent): void => {
		this.onFocusChange();
		if (this.preview.focused !== undefined) {
			consume(paste);
			this.preview.focused.appendQuery(Buffer.from(paste.bytes).toString("utf8"));
			return;
		}

		if (this.review.view.visible && this.review.editing) {
			return;
		}

		if (this.choice.view.visible && this.choice.editing) {
			return;
		}

		if (this.settings.view.visible) {
			if (this.settings.secretEditing) {
				this.settings.appendSecret(Buffer.from(paste.bytes).toString("utf8").trim());
				consume(paste);
			} else if (!this.settings.editing) {
				this.settings.addFilterText(Buffer.from(paste.bytes).toString("utf8"));
				consume(paste);
			}

			return;
		}

		if (this.picker.view.visible) {
			this.picker.addFilterText(Buffer.from(paste.bytes).toString("utf8"));
		}

		if (this.inputBlocked) {
			consume(paste);
		} else if (this.filePicker.view.visible) {
			consume(paste);
			this.filePicker.appendQuery(Buffer.from(paste.bytes).toString("utf8"));
		}
	};

	/** 审批内容至少出现在一帧后才能接受确认 */
	private readonly onFrame: () => void = (): void => {
		this.paintedApprovalId = this.approvalId;
		this.paintedChoiceId = this.settings.id ?? this.choice.id;
		this.review.markPainted();
		if (this.layout.visible) {
			this.transcript.refreshReading();
			if (this.toolsActive !== (this.conversationActive && this.transcript.browsingTools)) {
				this.updateStatus(this.controller.snapshot());
			}
		}

		if (!this.inputBlocked && !this.terminal.focused) {
			if (this.updateCommandMatches()) {
				this.updateDraft();
			}

			this.resizeComposer();
		} else if (this.approvalId !== undefined) {
			const visible: boolean = this.approvalScroll.scrollHeight > this.approvalScroll.viewport.height
				+ (this.approvalClipping.visible ? 1 : 0);
			if (this.approvalClipping.visible !== visible) {
				this.approvalClipping.visible = visible;
			}
		}
	};

	/**
	 * 切换面板与窗口缩放均按对话真实可用宽度重排
	 * @param width 扣除外边距与右栏后的列数
	 */
	private resizeConversation(width: number): void {
		const columns: number = Math.min(144, width);
		if (this.columns === columns) {
			return;
		}

		this.columns = columns;
		this.transcript.resize(this.columns);
		this.layout.width = this.columns;
		this.composerActive = undefined;
		this.diffLink.content = this.columns < 60 ? " /diff" : "  /diff 改动";
		this.evidenceLink.content = this.columns < 60 ? " /review" : "  /review 验证";
		this.welcome.resize(this.columns, this.renderer.height);
	}

	/** 在较矮的终端保留对话空间，并更新交互窗格布局 */
	private readonly onResize: () => void = (): void => {
		if (this.layout.visible) {
			// 仅调整高度也可能让滚动区暂时容下全文，重排前仍要记录原阅读位置
			this.transcript.resize(this.columns);
		}

		this.settings.resize(Math.max(1, Math.min(144, this.renderer.width - 4)), this.renderer.height);
		this.refresh();
		this.welcome.resize(this.columns, this.renderer.height);
		this.resizeComposer();
		this.resizeApproval();
	};

	/** 编辑区随草稿增长并为对话保留空间 */
	private resizeComposer(): void {
		const rows: number = Math.max(this.editor.lineCount, this.editor.virtualLineCount);
		const height: number = 2 + Math.min(rows, Math.max(1, Math.floor(this.renderer.height / 4)));
		if (height !== this.composerHeight) {
			this.composerHeight = height;
			this.composer.height = height;
			this.updateDock(this.controller.snapshot());
		}
	}

	/** 将审批放在底部，长命令和补丁可独立滚动 */
	private resizeApproval(): void {
		const body: string = this.controller.snapshot().approval?.text ?? "";
		const width: number = Math.max(1, this.columns - 2);
		const widthMethod: RenderContext["widthMethod"] = this.layout.ctx.widthMethod;
		let bodyRows: number = 0;
		for (const line of body.split("\n")) {
			bodyRows += Math.max(1, Math.ceil(measureEditText(line, { widthMethod }) / width));
			if (bodyRows >= this.renderer.height) {
				break;
			}
		}

		this.approval.height = Math.max(1, Math.min(this.renderer.height - 1,
			7 + bodyRows + (this.columns < 45 ? 2 : 0)));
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
