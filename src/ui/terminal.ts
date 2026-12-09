import {
	BoxRenderable, type CliRenderer, type CliRendererErrorEvent, CliRenderEvents, createCliRenderer, type KeyEvent,
	type PasteEvent, type RenderContext, ScrollBoxRenderable, TextareaRenderable, TextAttributes, TextRenderable,
} from "@opentui/core";

import type { ITokenUsageInfo } from "../types.js";
import type { IApprovalView, TApprovalDecision } from "./approvals.js";
import type { ITerminalState, TerminalController } from "./controller.js";
import { TerminalPane } from "./terminalPane.js";
import { safeTerminalText, TerminalTranscript } from "./terminalTranscript.js";

/** 渲染器只持有交互所需的控制器接口 */
export type TTerminalController = Pick<TerminalController,
	"snapshot" | "subscribe" | "inputHistory" | "submit" | "cancelTurn" | "requestExit" |
	"decideApproval" | "attachTerminal"
>;

interface IApprovalChoice {
	/** 提交给控制器的授权决定 */
	readonly decision: TApprovalDecision;
	/** 用户看到的操作标签 */
	readonly label: string;
}

interface IDraft {
	/** 翻阅历史前保存的草稿 */
	text: string;
	/** 由原生编辑器管理的文档位置 */
	cursor: number;
}

const choices: readonly IApprovalChoice[] = [
	{ decision: "deny", label: "拒绝" },
	{ decision: "once", label: "仅本次" },
	{ decision: "session", label: "本会话" },
];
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
	private readonly layout: BoxRenderable;
	private readonly header: TextRenderable;
	private readonly transcript: TerminalTranscript;
	private readonly terminal: TerminalPane;
	private readonly editor: TextareaRenderable;
	private readonly footer: TextRenderable;
	private readonly approval: BoxRenderable;
	private readonly approvalScroll: ScrollBoxRenderable;
	private readonly approvalBody: TextRenderable;
	private readonly approvalActions: TextRenderable;
	private readonly unsubscribe: () => void;
	private readonly ticker: NodeJS.Timeout;
	private readonly onExit: () => void;
	private approvalId: string | undefined;
	private paintedApprovalId: string | undefined;
	private approvalChoice: number = 0;
	private historyIndex: number | undefined;
	private unsent: IDraft | undefined;
	private headerText: string = "";
	private footerText: string = "";
	private disposed: boolean = false;

	/**
	 * 安装会话、审批和交互终端共用的界面
	 * @param renderer 负责外层终端的渲染器
	 * @param controller 业务状态和受信任输入入口
	 * @param onExit 会话要求结束时的回调
	 */
	public constructor(renderer: CliRenderer, controller: TTerminalController, onExit: () => void) {
		this.renderer = renderer;
		this.controller = controller;
		this.onExit = onExit;
		const context: RenderContext = renderer.root.ctx;
		this.layout = new BoxRenderable(context, {
			id: "nano", width: "100%", height: "100%", flexDirection: "column", backgroundColor: "#111D2A",
		});
		this.header = new TextRenderable(context, {
			fg: "#9CE3FA", attributes: TextAttributes.BOLD, wrapMode: "word",
			width: "100%", flexShrink: 0, maxHeight: 3,
		});
		this.transcript = new TerminalTranscript(context);
		this.terminal = new TerminalPane(
			context, controller.attachTerminal.bind(controller), this.focusEditor.bind(this),
		);
		this.editor = new TextareaRenderable(context, {
			id: "composer", width: "100%", height: 3, flexShrink: 0, wrapMode: "word",
			backgroundColor: "#142538", focusedBackgroundColor: "#20384D", textColor: "#F0F6FC",
			placeholder: "输入消息…", onSubmit: this.submitDraft.bind(this),
			keyBindings: [
				{ name: "return", action: "submit" },
				{ name: "return", shift: true, action: "newline" },
				{ name: "linefeed", action: "newline" },
			],
		});
		this.footer = new TextRenderable(context, {
			id: "session-status", fg: "#A9BBCD", wrapMode: "word", width: "100%", flexShrink: 0, maxHeight: 5,
		});
		this.layout.add(this.header);
		this.layout.add(this.transcript.view);
		this.layout.add(this.terminal.view);
		this.layout.add(this.editor);
		this.layout.add(this.footer);

		this.approval = new BoxRenderable(context, {
			id: "approval", width: "100%", height: "100%", flexDirection: "column",
			backgroundColor: "#201A0F", paddingX: 1, visible: false,
		});
		this.approval.add(new TextRenderable(context, {
			content: "确认宿主权限", fg: "#F8CC86", height: 1, attributes: TextAttributes.BOLD, flexShrink: 0,
		}));
		this.approvalScroll = new ScrollBoxRenderable(context, {
			width: "100%", flexGrow: 1, flexBasis: 0, minHeight: 1,
		});
		this.approvalBody = new TextRenderable(context, {
			fg: "#F4E5C9", width: "100%", wrapMode: "char", flexShrink: 0,
		});
		this.approvalScroll.add(this.approvalBody);
		this.approval.add(this.approvalScroll);
		this.approvalActions = new TextRenderable(context, {
			fg: "#F8CC86", wrapMode: "word", width: "100%", flexShrink: 0, maxHeight: 4,
		});
		this.approval.add(this.approvalActions);
		renderer.root.add(this.layout);
		renderer.root.add(this.approval);

		const update: () => void = this.refresh.bind(this);
		this.unsubscribe = controller.subscribe(update);
		this.ticker = setInterval(update, 200);
		this.ticker.unref();
		renderer.keyInput.prependListener("keypress", this.onKey);
		renderer.keyInput.prependListener("keyrelease", this.onKeyRelease);
		renderer.keyInput.prependListener("paste", this.onPaste);
		renderer.on(CliRenderEvents.RESIZE, this.onResize);
		renderer.on(CliRenderEvents.FRAME, this.onFrame);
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
		this.approval.destroyRecursively();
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

		const approval: IApprovalView | undefined = state.approval;
		if (approval?.id !== this.approvalId) {
			this.approvalId = approval?.id;
			this.paintedApprovalId = undefined;
			this.approvalChoice = 0;
			this.terminal.setBlocked(approval !== undefined);
			this.layout.visible = approval === undefined;
			this.approval.visible = approval !== undefined;
			if (approval === undefined) {
				this.focusEditor();
			} else {
				this.editor.blur();
				this.approvalBody.content = approval.text;
				this.approvalScroll.scrollTo(0);
				this.showApprovalChoice();
				this.renderer.requestRender();
			}
		}

		this.terminal.update(state.jobs, this.renderer.height);
		this.transcript.update(state);
		this.updateStatus(state);
	}

	/**
	 * 计算标题和本地运行状态，只有变化时才更新终端组件
	 * @param state 控制器提供的当前状态
	 */
	private updateStatus(state: ITerminalState): void {
		const scope: string = state.executionAvailable ? state.scope : `${state.scope} · 本地执行不可用`;
		const header: string = `Nano CLI Agent · ${state.model}\n${state.workspaceRoot} · ${scope}`;
		if (header !== this.headerText) {
			this.headerText = header;
			this.header.content = header;
		}

		const lines: string[] = [];
		const usage: string = tokenLine(state.usage, state.contextWindow);
		if (usage !== "") {
			lines.push(usage);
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

		lines.push("Enter 发送 · Shift+Enter 换行 · Alt+↑/↓/Enter 查看工具 · Esc 取消 · Ctrl+C 退出");
		const footer: string = lines.join("\n");
		if (footer !== this.footerText) {
			this.footerText = footer;
			this.footer.content = footer;
		}
	}

	/** 只有审批结束且界面存活时才恢复编辑器焦点 */
	private focusEditor(): void {
		if (!this.disposed && !this.renderer.isDestroyed && this.approvalId === undefined) {
			this.editor.focus();
		}
	}

	/** 保留忙碌期间的草稿，除非用户提交的是本地指令 */
	private submitDraft(): void {
		const draft: string = this.editor.plainText;
		const prompt: string = draft.trim();
		const local: boolean = /^(?:(?:exit|quit)$|\/permissions(?:\s|$))/iu.test(prompt);
		const state: ITerminalState = this.controller.snapshot();
		if (prompt.length === 0 || state.approval !== undefined || (state.streamingText !== undefined && !local)) {
			return;
		}

		this.editor.setText("");
		this.historyIndex = undefined;
		this.unsent = undefined;
		void this.controller.submit(draft);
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
		const labels: string[] = [];
		for (const [index, choice] of choices.entries()) {
			labels.push(index === this.approvalChoice ? `【${choice.label}】` : choice.label);
		}

		this.approvalActions.content = `${labels.join("   ")}\n←/→ 选择 · Enter 确认 · Esc 取消本轮 · PgUp/PgDn 滚动`;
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

		if (key.name === "escape" && state.streamingText !== undefined) {
			consume(key);
			this.controller.cancelTurn();
		} else if ((key.meta || key.option) && (key.name === "up" || key.name === "down")) {
			consume(key);
			this.transcript.selectTool(key.name === "up" ? -1 : 1);
		} else if ((key.meta || key.option) && key.name === "return") {
			consume(key);
			this.transcript.toggleSelected();
		} else if (key.name === "pageup" || key.name === "pagedown") {
			consume(key);
			this.transcript.view.scrollBy(key.name === "pageup" ? -1 : 1, "viewport");
		} else if (!key.shift && !key.ctrl && !key.meta && !key.option && (key.name === "up" || key.name === "down")) {
			if (this.browseHistory(key.name === "up" ? -1 : 1)) {
				consume(key);
			}
		}
	};

	/**
	 * 阻止释放按键被转发给审批之后的终端组件
	 * @param key 终端解析的释放事件
	 */
	private readonly onKeyRelease: (key: KeyEvent) => void = (key: KeyEvent): void => {
		if (this.controller.snapshot().approval !== undefined || key.name === "f6" || key.name === "f7") {
			consume(key);
		}
	};

	/**
	 * 审批期间粘贴不能进入编辑器或 PTY
	 * @param paste 粘贴事件
	 */
	private readonly onPaste: (paste: PasteEvent) => void = (paste: PasteEvent): void => {
		if (this.controller.snapshot().approval !== undefined) {
			consume(paste);
		}
	};

	/** 审批内容至少出现在一帧后才能接受确认 */
	private readonly onFrame: () => void = (): void => {
		this.paintedApprovalId = this.approvalId;
	};

	/** 在较矮的终端保留对话空间，并更新交互窗格布局 */
	private readonly onResize: () => void = (): void => {
		this.editor.height = Math.max(1, Math.min(4, Math.floor(this.renderer.height * 0.17)));
		this.refresh();
	};
}

/**
 * 将应用挂载到现有 OpenTUI 渲染器
 * @param renderer 会话使用的渲染器
 * @param controller 会话业务接口
 * @param onExit 用户退出会话时的处理函数
 * @returns 清理界面资源的函数
 */
export function mountTerminal(renderer: CliRenderer, controller: TTerminalController, onExit: () => void): () => void {
	const view: TerminalView = new TerminalView(renderer, controller, onExit);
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

		dispose = mountTerminal(renderer, controller, stop);
		if (!renderer.isDestroyed) {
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
