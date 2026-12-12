import {
	BoxRenderable, type EmbeddedTerminalDataSource, EmbeddedTerminalRenderable, type RenderContext, TextRenderable,
} from "@opentui/core";

import type { IExecutionSummary, IExecutionTerminal, TTerminalEvent } from "../agent/execution/types.js";
import type { TerminalController } from "./controller.js";
import { safeTerminalText } from "./terminalText.js";
import type { ITerminalTheme } from "./terminalTheme.js";

interface ITerminalSlot {
	/** 本次 PTY 连接的作业编号 */
	readonly id: string;
	/** 只在此连接内显示的终端屏幕 */
	readonly screen: EmbeddedTerminalRenderable;
	/** 订阅完成前收到的日志重放块 */
	readonly replay: Uint8Array[];
	/** 绑定后用于输入、调整尺寸和释放的连接 */
	channel: IExecutionTerminal | undefined;
}

/** 进程结束时尚未送达的输入或尺寸通知无须重试 */
function ignoreClosedPty(): void {}

/** 将一个显式选中的宿主 PTY 接到主界面，保留独立的终端屏幕 */
export class TerminalPane {
	/** 包含标题和独立终端屏幕的面板 */
	public readonly view: BoxRenderable;
	private readonly context: RenderContext;
	private readonly subscribe: TerminalController["attachTerminal"];
	private readonly onClosed: () => void;
	private readonly heading: TextRenderable;
	private readonly slots: Map<string, ITerminalSlot> = new Map<string, ITerminalSlot>();
	private jobs: IExecutionSummary[] = [];
	private active: ITerminalSlot | undefined;
	private suspended: ITerminalSlot | undefined;
	private blocked: boolean = false;

	/**
	 * 创建 PTY 区域和受信任的附加入口
	 * @param context 主界面渲染上下文
	 * @param subscribe 将 UI 附加到指定作业的入口
	 * @param onClosed 活跃屏幕被回收时交回界面焦点的回调
	 * @param theme 主界面采用的宿主色板
	 */
	public constructor(
		context: RenderContext, subscribe: TerminalController["attachTerminal"], onClosed: () => void,
		theme: ITerminalTheme,
	) {
		this.context = context;
		this.subscribe = subscribe;
		this.onClosed = onClosed;
		this.view = new BoxRenderable(context, {
			id: "job-terminal", flexDirection: "column", width: "100%", flexShrink: 0, height: 8,
			backgroundColor: theme.background, visible: false,
		});
		this.heading = new TextRenderable(context, {
			height: 1, flexShrink: 0, truncate: true, fg: theme.accent, width: "100%",
		});
		this.view.add(this.heading);
	}

	/** 判断键盘是否正在操作嵌入终端 */
	public get focused(): boolean {
		return this.active?.screen.focused === true;
	}

	/** 判断当前是否可以选择正在运行的交互作业 */
	public get hasJobs(): boolean {
		return this.jobs.length > 0;
	}

	/**
	 * 更新作业集合与面板高度，失去权限时释放屏幕和连接
	 * @param jobs 会话可见的作业集合
	 * @param height 主终端当前行数
	 */
	public update(jobs: readonly IExecutionSummary[], height: number): void {
		this.jobs = [];
		const running: Set<string> = new Set<string>();
		for (const job of jobs) {
			if (job.inputMode === "pty" && job.status === "running") {
				this.jobs.push(job);
				running.add(job.sessionId);
			}
		}

		this.view.height = Math.max(3, Math.min(16, Math.floor(height * 0.34)));
		for (const [id, slot] of this.slots) {
			if (!running.has(id)) {
				this.remove(slot, true);
			}
		}
	}

	/**
	 * 授权面板显示时冻结当前屏幕的输入与终端响应
	 * @param blocked 是否存在需要优先处理的应用交互
	 */
	public setBlocked(blocked: boolean): void {
		if (blocked && !this.blocked && this.focused) {
			this.suspended = this.active;
		}

		this.blocked = blocked;
		this.view.visible = !blocked && this.active !== undefined;
		if (blocked) {
			this.active?.screen.blur();
		} else if (this.suspended !== undefined) {
			// 只交还原连接，不能让另一个作业接收审批后的输入
			if (this.active === this.suspended) {
				this.active.screen.focus();
			}

			this.suspended = undefined;
		}
	}

	/** 在当前 PTY 与对话编辑区之间切换焦点 */
	public toggleFocus(): boolean {
		if (this.blocked) {
			return false;
		}

		const active: ITerminalSlot | undefined = this.active;
		if (active === undefined) {
			const job: IExecutionSummary | undefined = this.jobs[0];
			return job !== undefined && this.attach(job);
		}

		if (active.screen.focused) {
			active.screen.blur();
			return false;
		}

		active.screen.focus();
		return true;
	}

	/** 切到下一个交互作业，并将焦点交给其终端 */
	public focusNext(): boolean {
		if (this.blocked || this.jobs.length === 0) {
			return false;
		}

		let index: number = -1;
		for (const [position, job] of this.jobs.entries()) {
			if (job.sessionId === this.active?.id) {
				index = position;
				break;
			}
		}

		const job: IExecutionSummary | undefined = this.jobs[(index + 1) % this.jobs.length];
		return job !== undefined && this.attach(job);
	}

	/** 释放所有终端订阅和屏幕 */
	public dispose(): void {
		for (const slot of this.slots.values()) {
			this.remove(slot, false);
		}
	}

	/**
	 * 附加终端并播放其有界历史，暂存同步返回的输出直到连接建立
	 * @param job 明确选择且尚在运行的交互式作业
	 */
	private attach(job: IExecutionSummary): boolean {
		const existing: ITerminalSlot | undefined = this.slots.get(job.sessionId);
		if (existing !== undefined) {
			this.show(existing, job.description);
			return true;
		}

		const id: string = job.sessionId;
		/**
		 * 把原始键盘或终端响应交还产生它们的作业
		 * @param bytes 组件编码的字节
		 * @param source 区分用户输入与自动终端响应
		 */
		const send: (bytes: Uint8Array, source: EmbeddedTerminalDataSource) => void = (
			bytes: Uint8Array, source: EmbeddedTerminalDataSource,
		): void => {
			const slot: ITerminalSlot | undefined = this.slots.get(id);
			if (!this.blocked && (source === "response" || (slot === this.active && slot?.screen.focused === true))) {
				void slot?.channel?.write(bytes).catch(ignoreClosedPty);
			}
		};

		/**
		 * 将布局后的真实行列变化同步给同一个 PTY
		 * @param columns 当前终端列数
		 * @param rows 当前终端行数
		 */
		const resize: (columns: number, rows: number) => void = (columns: number, rows: number): void => {
			const slot: ITerminalSlot | undefined = this.slots.get(id);
			if (!this.blocked && slot === this.active && columns > 0 && rows > 0) {
				void slot?.channel?.resize(columns, rows).catch(ignoreClosedPty);
			}
		};

		const screen: EmbeddedTerminalRenderable = new EmbeddedTerminalRenderable(this.context, {
			id: `job-screen-${id}`, width: "100%", flexGrow: 1, flexBasis: 0, minHeight: 1, maxScrollback: 1000,
			visible: false,
			onData: send, onTerminalResize: resize,
		});
		const slot: ITerminalSlot = { id, screen, replay: [], channel: undefined };
		this.slots.set(id, slot);
		/**
		 * 只接收当前连接的原始输出及销毁通知
		 * @param event 终端传输事件
		 */
		const receive: (event: TTerminalEvent) => void = (event: TTerminalEvent): void => {
			if (this.slots.get(id) !== slot) {
				return;
			}

			if (event.type === "closed") {
				this.remove(slot, true);
			} else if (slot.channel === undefined) {
				slot.replay.push(event.bytes);
			} else {
				screen.write(event.bytes);
			}
		};

		const channel: IExecutionTerminal | undefined = this.subscribe(id, receive);
		if (channel === undefined || this.slots.get(id) !== slot) {
			channel?.detach();
			this.remove(slot, false);
			return false;
		}

		slot.channel = channel;
		this.view.add(screen);
		this.show(slot, job.description);
		for (const chunk of slot.replay) {
			screen.write(chunk);
		}

		slot.replay.length = 0;
		return true;
	}

	/**
	 * 切换已有画面，保留后台屏幕的状态以免重复应答历史终端查询
	 * @param slot 本次显式选中的终端连接
	 * @param description 作业描述
	 */
	private show(slot: ITerminalSlot, description: string): void {
		if (this.active !== undefined && this.active !== slot) {
			this.active.screen.blur();
			this.active.screen.visible = false;
		}

		this.active = slot;
		this.heading.content = `交互终端 · ${safeTerminalText(description)}`;
		this.view.visible = true;
		slot.screen.visible = true;
		slot.screen.focus();
	}

	/**
	 * 解绑前清除连接记录，让滞后的回调无法使用原连接
	 * @param slot 要释放的作业连接
	 * @param returnFocus 活跃终端关闭时是否恢复对话焦点
	 */
	private remove(slot: ITerminalSlot, returnFocus: boolean): void {
		if (this.slots.get(slot.id) !== slot) {
			return;
		}

		this.slots.delete(slot.id);
		if (this.suspended === slot) {
			this.suspended = undefined;
		}

		const active: boolean = this.active === slot;
		if (active) {
			this.active = undefined;
			this.view.visible = false;
		}

		slot.channel?.detach();
		slot.screen.blur();
		slot.screen.destroyRecursively();
		if (active && returnFocus) {
			this.onClosed();
		}
	}
}
