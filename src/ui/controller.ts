import { randomUUID } from "node:crypto";
import { inspect, stripVTControlCharacters } from "node:util";

import { captureToolText, SessionHistory } from "../agent/context/sessionHistory.js";
import { ExecutionSession, type IHostApproval, type THostApprover } from "../agent/execution/session.js";
import type {
	IExecutionBackend, IExecutionSummary, IExecutionTerminal, TTerminalEvent, TWriteScope,
} from "../agent/execution/types.js";
import { type IRunResult, runAgent, type TToolEvent } from "../agent/runAgent.js";
import { traceTurn } from "../laminar.js";
import type { IOpenAIConfig, ITokenUsageInfo } from "../types.js";
import { ApprovalBroker, displayText, type IApprovalView, type TApprovalDecision } from "./approvals.js";
import { appendInputHistory, deduplicateInputHistory, readInputHistory } from "./inputHistory.js";

export interface ITextMessage {
	/** 会话内用于显示和导航的唯一消息序号 */
	readonly id: number;
	/** 消息的来源或状态 */
	readonly role: "user" | "assistant" | "error" | "cancelled";
	/** 已转化为安全终端文本的正文 */
	readonly content: string;
}

interface IToolDetail {
	/** 结果所在的工具执行阶段 */
	readonly label: "输出" | "中间输出" | "错误";
	/** 有边界的显示文本 */
	readonly content: string;
}

export interface IToolMessage {
	/** 从调用开始到完成保持不变的显示序号 */
	readonly id: number;
	/** 将该信息渲染为工具执行记录 */
	readonly role: "tool";
	/** 被调用的工具名 */
	readonly name: string;
	/** 工具执行的当前阶段 */
	readonly status: "执行中" | "未完成" | "已完成" | "失败";
	/** 发送给工具的参数文本 */
	readonly input: string;
	/** 尚未收到工具结果时省略 */
	readonly detail?: IToolDetail;
}

export type TTerminalMessage = ITextMessage | IToolMessage;

export interface ITerminalState {
	/** 已经定稿的会话记录 */
	readonly messages: readonly TTerminalMessage[];
	/** 当前活动轮次仍可更新的工具记录 */
	readonly liveTools: readonly IToolMessage[];
	/** 有活跃轮次时为尚未定稿的助手文本 */
	readonly streamingText: string | undefined;
	/** 当前模型标识 */
	readonly model: string;
	/** 当前模型配置的推理强度 */
	readonly reasoningEffort?: IOpenAIConfig["reasoningEffort"];
	/** 执行会话固定的实际工作目录 */
	readonly workspaceRoot: string;
	/** 执行会话的当前写入范围 */
	readonly scope: TWriteScope;
	/** 当前进程是否有支持的本地执行后端 */
	readonly executionAvailable: boolean;
	/** 本会话仍可访问的执行作业 */
	readonly jobs: readonly IExecutionSummary[];
	/** 本轮报告的 token 用量 */
	readonly usage: ITokenUsageInfo | undefined;
	/** 配置的上下文容量，单位为 token */
	readonly contextWindow: number | undefined;
	/** 当前独占用户输入的宿主审批 */
	readonly approval: IApprovalView | undefined;
	/** 最近一次本地权限操作的结果 */
	readonly permissionStatus: string | undefined;
	/** 界面应停止接收输入并退出 */
	readonly exitRequested: boolean;
}

interface IActiveTurn {
	/** 仅属于本轮的取消信号发起者 */
	readonly lifetime: AbortController;
	/** 当前轮次展示的工具记录，按首次出现的顺序保存 */
	readonly tools: Map<string, IToolMessage>;
	/** 拼接助手发来的原始文本，再整体进行终端过滤 */
	text: string;
}

/**
 * 将转义过的输出安全交给文本视图，原始 VT 只交给终端组件
 * @param text 来自模型、工具或工作区的原始文本
 */
function safeText(text: string): string {
	return displayText(stripVTControlCharacters(text));
}

/**
 * 格式化并限制单项工具预览，不影响模型或历史使用的原始结果
 * @param value 工具调用事件携带的原始值
 */
function formatToolValue(value: unknown): string {
	const formatted: string = value instanceof Error
		? value.message
		: typeof value === "string" && value !== ""
			? value
			: inspect(value, { customInspect: false, depth: 10, maxArrayLength: 100, maxStringLength: 32_768 });
	const captured: ReturnType<typeof captureToolText> = captureToolText(safeText(formatted));
	return captured.truncated ? `${captured.text}\n[显示已截断]` : captured.text;
}

/**
 * 从当前工具事件创建用于界面展示的快照
 * @param event 来自 SDK 的工具事件
 * @param id 同一个调用始终复用的显示编号
 */
function toToolMessage(event: TToolEvent, id: number): IToolMessage {
	const pending: IToolMessage = {
		id, role: "tool", name: safeText(event.toolName), status: "执行中", input: formatToolValue(event.input),
	};
	switch (event.type) {
		case "tool-call":
			break;
		case "tool-result":
			return {
				...pending,
				status: event.preliminary === true ? "执行中" : "已完成",
				detail: {
					label: event.preliminary === true ? "中间输出" : "输出",
					content: formatToolValue(event.output),
				},
			};
		case "tool-error":
			return { ...pending, status: "失败", detail: { label: "错误", content: formatToolValue(event.error) } };
	}

	return pending;
}

/** 持有独立会话档案、宿主审批、终端授权和模型轮次 */
export class TerminalController {
	readonly #config: IOpenAIConfig;
	readonly #session: ExecutionSession;
	readonly #approvals: ApprovalBroker;
	readonly #history: SessionHistory = new SessionHistory();
	readonly #sessionId: string = randomUUID();
	readonly #listeners: Set<() => void> = new Set();
	#inputHistory: string[] = readInputHistory();
	#messages: readonly TTerminalMessage[] = [];
	#nextId: number = 0;
	#active: IActiveTurn | undefined;
	#activeTask: Promise<void> | undefined;
	#usage: ITokenUsageInfo | undefined;
	#permissionStatus: string | undefined;
	#terminalWrites: AbortController = new AbortController();
	#exitRequested: boolean = false;
	#closing: Promise<void> | undefined;

	/**
	 * 创建控制器和最多存活到终端退出的执行会话
	 * @param config 模型网关配置
	 * @param workspaceRoot 经 CLI 解析的实际工作区
	 * @param initialScope 用户从 CLI 参数选择的初始权限
	 * @param backend 当前平台提供的本地执行后端
	 */
	public constructor(
		config: IOpenAIConfig,
		workspaceRoot: string,
		initialScope: TWriteScope = "workspace",
		backend?: IExecutionBackend,
	) {
		this.#config = config;
		this.#approvals = new ApprovalBroker(workspaceRoot, this.#approvalChanged.bind(this));
		this.#session = new ExecutionSession({
			workspaceRoot, initialScope, ...(backend === undefined ? {} : { backend }),
			approveHost: this.#approveHost.bind(this),
		});
	}

	/** 已读取的输入历史，按最近一次发送位置去重 */
	public get inputHistory(): readonly string[] {
		return this.#inputHistory;
	}

	/** 读取当前状态及作业最新进度，供渲染器重绘 */
	public snapshot(): ITerminalState {
		return {
			messages: this.#messages,
			liveTools: this.#active === undefined ? [] : [...this.#active.tools.values()],
			streamingText: this.#active === undefined ? undefined : safeText(this.#active.text),
			model: safeText(this.#config.modelName),
			reasoningEffort: this.#config.reasoningEffort,
			workspaceRoot: safeText(this.#session.workspaceRoot),
			scope: this.#session.scope,
			executionAvailable: this.#session.available,
			jobs: this.#session.listExecutions(),
			usage: this.#usage,
			contextWindow: this.#config.contextWindow,
			approval: this.#approvals.active,
			permissionStatus: this.#permissionStatus,
			exitRequested: this.#exitRequested,
		};
	}

	/**
	 * 注册渲染时监听的状态变化
	 * @param listener 用于重绘或更新焦点的回调
	 */
	public subscribe(listener: () => void): () => void {
		this.#listeners.add(listener);
		/** 清除此界面的监听器 */
		const unsubscribe: () => void = (): void => {
			this.#listeners.delete(listener);
		};

		return unsubscribe;
	}

	/**
	 * 接收输入区的用户内容，优先处理无需模型的本地命令
	 * @param prompt 编辑器提交的完整文本
	 */
	public async submit(prompt: string): Promise<void> {
		const command: string = prompt.trim().toLowerCase();
		if (command === "" || this.#exitRequested || this.#approvals.active !== undefined) {
			return;
		}

		if (command === "/exit" || command === "exit" || command === "quit") {
			this.requestExit();
			return;
		}

		const [name, ...args]: string[] = command.split(/\s+/u);
		if (name === "/permissions") {
			if (args.length === 1 && args[0] === "workspace") {
				await this.revokeHost();
			} else {
				this.#permissionStatus = args.length === 0
					? `当前写入范围为 ${this.#session.scope} · /permissions workspace 收回宿主权限`
					: "可用权限命令为 /permissions workspace。";
				this.#notify();
			}

			return;
		}

		if (this.#active !== undefined) {
			return;
		}

		appendInputHistory(prompt);
		this.#inputHistory = deduplicateInputHistory([...this.#inputHistory, prompt]);
		this.#appendText("user", prompt);
		const turn: IActiveTurn = { lifetime: new AbortController(), tools: new Map(), text: "" };
		this.#active = turn;
		const task: Promise<void> = this.#runTurn(turn, prompt);
		this.#activeTask = task;
		this.#notify();
		try {
			await task;
		} finally {
			if (this.#activeTask === task) {
				this.#activeTask = undefined;
			}
		}
	}

	/** 取消当前模型轮次及其尚未交付的工具和审批 */
	public cancelTurn(): void {
		this.#active?.lifetime.abort();
	}

	/**
	 * 由可信键盘事件消费当前审批，迟到的旧编号会被拒绝
	 * @param id 当前显示的审批编号
	 * @param decision 真实用户选择的权限
	 */
	public decideApproval(id: string, decision: TApprovalDecision): boolean {
		return !this.#exitRequested && this.#approvals.decide(id, decision);
	}

	/** 失效宿主权限后等待作业管理器回收宿主进程树 */
	public async revokeHost(): Promise<void> {
		if (this.#exitRequested) {
			return;
		}

		this.#permissionStatus = "当前写入范围为 workspace，正在回收宿主作业。";
		try {
			const cleanup: Promise<void> = this.#session.revokeHost();
			this.#notify();
			await cleanup;
			this.#permissionStatus = "当前写入范围为 workspace，宿主权限已收回。";
		} catch {
			this.#permissionStatus = "当前写入范围为 workspace，部分宿主作业回收失败。";
		}

		this.#notify();
	}

	/**
	 * 连接真实用户选中的宿主终端作业，审批期间阻断输入与自动响应
	 * @param sessionId 用户选中的活动作业
	 * @param listener 原始 PTY 数据和关闭事件的接收者
	 */
	public attachTerminal(sessionId: string, listener: (event: TTerminalEvent) => void): IExecutionTerminal | undefined {
		if (this.#exitRequested || this.#approvals.active !== undefined) {
			return undefined;
		}

		const terminal: IExecutionTerminal | undefined = this.#session.attachTerminal(sessionId, listener);
		if (terminal === undefined) {
			return undefined;
		}

		/**
		 * 只在没有审批时接受人工输入或仿真终端应答
		 * @param chars 编码的按键、粘贴或终端应答
		 * @param lifetime 调用者本次输入的可选有效期
		 */
		const write: IExecutionTerminal["write"] = (chars: string | Uint8Array, lifetime?: AbortSignal): Promise<void> => {
			const current: AbortSignal = this.#terminalWrites.signal;
			if (current.aborted) {
				return Promise.resolve();
			}

			return terminal.write(chars, lifetime === undefined ? current : AbortSignal.any([current, lifetime]));
		};

		/**
		 * 将显示区域的实际大小同步到已选中的终端
		 * @param columns 终端列数
		 * @param rows 终端行数
		 */
		const resize: IExecutionTerminal["resize"] = (columns: number, rows: number): Promise<void> =>
			this.#exitRequested ? Promise.resolve() : terminal.resize(columns, rows);

		return { write, resize, detach: terminal.detach.bind(terminal) };
	}

	/** 告知界面结束交互，并撤销正在显示的宿主审批 */
	public requestExit(): void {
		if (this.#exitRequested) {
			return;
		}

		this.#exitRequested = true;
		this.#terminalWrites.abort();
		this.cancelTurn();
		this.#notify();
	}

	/** 等待模型取消与本次终端会话持有的进程和文件操作退出 */
	public close(): Promise<void> {
		this.requestExit();
		this.#closing ??= this.#closePending();
		return this.#closing;
	}

	/** 等两边都结束后再交给 CLI 刷新链路与退出 */
	async #closePending(): Promise<void> {
		const settled: PromiseSettledResult<void>[] =
			await Promise.allSettled([this.#activeTask ?? Promise.resolve(), this.#session.close()]);
		for (const result of settled) {
			if (result.status === "rejected") {
				throw result.reason;
			}
		}
	}

	/**
	 * 只向当前模型轮次发起宿主授权，由会话核对已绑定的启动请求
	 * @param request 绑定到本轮工具调用的具体操作
	 * @param signal 轮次或权限变更时失效的信号
	 */
	#approveHost(request: IHostApproval, signal: AbortSignal): ReturnType<THostApprover> {
		const active: IActiveTurn | undefined = this.#active;
		if (active === undefined || this.#exitRequested || request.toolCallId === undefined) {
			return Promise.resolve("deny");
		}

		return this.#approvals.request(request, AbortSignal.any([active.lifetime.signal, signal]));
	}

	/** 在界面重绘前暂停透传，丢弃已排队的旧键盘输入与自动回应 */
	#approvalChanged(): void {
		if (this.#approvals.active !== undefined) {
			this.#terminalWrites.abort();
		} else if (!this.#exitRequested) {
			this.#terminalWrites = new AbortController();
		}

		this.#notify();
	}

	/**
	 * 保存独立的显示消息，原始模型消息仍由 SessionHistory 管理
	 * @param role 要记录的消息来源
	 * @param content 原始正文
	 */
	#appendText(role: ITextMessage["role"], content: string): void {
		this.#messages = [...this.#messages, { id: this.#nextId++, role, content: safeText(content) }];
	}

	/**
	 * 保留本轮工具详情与最终消息，并保持执行工作区跨轮持续
	 * @param turn 当前活动轮次
	 * @param prompt 用户输入
	 */
	async #runTurn(turn: IActiveTurn, prompt: string): Promise<void> {
		/**
		 * 如果轮次还拥有界面，将模型 token 合入当前预览
		 * @param token 网关提供的文本增量
		 */
		const onToken: (token: string) => void = (token: string): void => {
			if (this.#active === turn && !turn.lifetime.signal.aborted) {
				turn.text += token;
				this.#notify();
			}
		};

		/**
		 * 按调用 ID 更新同一个工具记录
		 * @param event SDK 发出的工具状态
		 */
		const onToolEvent: (event: TToolEvent) => void = (event: TToolEvent): void => {
			if (this.#active === turn && !turn.lifetime.signal.aborted) {
				const id: number = turn.tools.get(event.toolCallId)?.id ?? this.#nextId++;
				turn.tools.set(event.toolCallId, toToolMessage(event, id));
				this.#notify();
			}
		};

		/** 将实际模型调用和回调绑定到同一个轮次 */
		const run: () => Promise<IRunResult> = (): Promise<IRunResult> =>
			runAgent(this.#config, this.#history, prompt, {
				onToken, onToolEvent, abortSignal: turn.lifetime.signal, executionSession: this.#session,
			});
		let role: ITextMessage["role"] = "assistant";
		let response: string;
		try {
			const result: IRunResult = await traceTurn(this.#sessionId, run);
			turn.lifetime.signal.throwIfAborted();
			this.#usage = result.usage;
			response = result.text;
		} catch (error) {
			if (turn.lifetime.signal.aborted) {
				role = "cancelled";
				response = "可以继续输入，先前的会话记录已保留。";
			} else {
				role = "error";
				response = error instanceof Error ? error.message : "请求失败，请重试。";
			}
		}

		this.#active = undefined;
		const tools: IToolMessage[] = [];
		for (const message of turn.tools.values()) {
			tools.push(message.status === "执行中" ? { ...message, status: "未完成" } : message);
		}

		this.#messages = [...this.#messages, ...tools];
		this.#appendText(role, response);
		this.#notify();
	}

	/** 通知渲染器获取新的同步快照 */
	#notify(): void {
		for (const listener of this.#listeners) {
			listener();
		}
	}
}
