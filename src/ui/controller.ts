import { inspect, stripVTControlCharacters } from "node:util";

import { captureToolText } from "../agent/context/sessionHistory.js";
import type { THostApprover } from "../agent/execution/session.js";
import type {
	IExecutionBackend, IExecutionSummary, IExecutionTerminal, TExecutionResult, TTerminalEvent, TWriteScope,
} from "../agent/execution/types.js";
import type { TToolEvent } from "../agent/runAgent.js";
import {
	type IFileReferenceInput, type IFileReferencePreview, listFileReferencePaths,
	prepareFileReferences, previewFileReference,
} from "../agent/sessions/fileReferences.js";
import { type IRecordedEffect, unsettledEffect } from "../agent/sessions/recovery.js";
import type { ISessionReview } from "../agent/sessions/review.js";
import { type IPreparedReferencedTurn, SessionRuntime, type TRuntimeEvent } from "../agent/sessions/runtime.js";
import {
	type ISessionJournal, type ISessionSummary, type ISessionWorkspace, readSessionWorkspace, type SessionStore,
} from "../agent/sessions/store.js";
import type { TResumeRequest } from "../interactiveOptions.js";
import type { IOpenAIConfig, ITokenUsageInfo } from "../types.js";
import { ApprovalBroker, displayText, type IApprovalView, type TApprovalDecision } from "./approvals.js";
import { appendInputHistory, deduplicateInputHistory, readInputHistory } from "./inputHistory.js";
import { parseTerminalCommand } from "./terminalCommands.js";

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
	readonly status: "执行中" | "已启动" | "回收中" | "待核实" | "已完成" | "通过" | "部分完成" | "失败";
	/** 仅在进程确实返回退出码时显示 */
	readonly exitCode?: number;
	/** 成功完成且可以和相邻只读工具合并展示 */
	readonly readOnly?: true;
	/** 发送给工具的参数文本 */
	readonly input: string;
	/** 尚未收到工具结果时省略 */
	readonly detail?: IToolDetail;
}

export type TTerminalMessage = ITextMessage | IToolMessage;

export interface ITerminalGitWorkspace {
	/** 当前工作树上的分支名，分离 HEAD 时省略 */
	readonly branch?: string | undefined;
	/** 当前提交的对象 ID，尚无提交时省略 */
	readonly head?: string | undefined;
}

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
	/** 是否配置了网关 API Key，不代表已经验证连接 */
	readonly gatewayConfigured?: boolean;
	/** 是否配置了独立的 DeepSeek 搜索凭据 */
	readonly searchAvailable?: boolean;
	/** 执行会话固定的实际工作目录 */
	readonly workspaceRoot: string;
	/** 最近一次本地查询发现的 Git 分支或提交 */
	readonly gitWorkspace?: ITerminalGitWorkspace | undefined;
	/** 本轮规则文件路径，或最近一次规则检查的状态 */
	readonly projectInstructions: string;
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
	/** 当前权限摘要或最近一次本地权限操作的结果 */
	readonly permissionStatus: string | undefined;
	/** 界面应停止接收输入并退出 */
	readonly exitRequested: boolean;
	/** 有持久化日志时展示会话编号 */
	readonly sessionId?: string | undefined;
	/** 会话存储、恢复或切换的最新提示 */
	readonly sessionNotice?: string | undefined;
	/** 当前会话可浏览但不可发起新轮次 */
	readonly sessionReadOnly?: boolean;
	/** 正在释放旧会话或打开新会话 */
	readonly sessionSwitching?: boolean;
	/** undefined 表示未打开选择器，空数组表示当前执行根无会话 */
	readonly sessionPicker?: readonly ISessionSummary[] | undefined;
	/** 供审阅面板与恢复首屏复用的会话事实 */
	readonly review?: ISessionReview;
	/** 当前正在执行本地重跑，可用轮次中断键取消 */
	readonly reviewRunning?: boolean;
}

interface IPreparedDraft {
	/** 只有当前运行时可以使用准备后的材料 */
	readonly runtime: SessionRuntime;
	/** 输入区确认发送的原稿快照 */
	readonly prompt: string;
	/** 已固定文件和规则的展开内容 */
	readonly prepared: IPreparedReferencedTurn;
}

interface IActiveView {
	/** 运行时在日志中分配给本轮的编号 */
	readonly id: string;
	/** 当前轮次展示的工具记录，按首次出现的顺序保存 */
	readonly tools: Map<string, IToolMessage>;
	/** 已由可信边界确认结果的工具行 */
	readonly confirmed: Set<string>;
	/** 拼接助手发来的原始文本，再整体进行终端过滤 */
	text: string;
}

type TSessionDestination = "new" | "first-turn" | {
	/** 用户明确选中的已保存会话 */
	readonly id: string;
};

const showWriteScope: unique symbol = Symbol("showWriteScope");

/**
 * 判断是否还有可以通过权限命令回收的宿主作业
 * @param job 当前会话中已交回的作业
 */
function isActiveHostJob(job: IExecutionSummary): boolean {
	return job.scope === "host" && (job.status === "running" || job.status === "stopping");
}

/**
 * 解释当前默认写入范围，并提供适用于现有授权的操作提示
 * @param scope 当前会话的默认写入范围
 * @param jobs 本会话仍可访问的作业
 */
function describeWriteScope(scope: TWriteScope, jobs: readonly IExecutionSummary[]): string {
	if (scope === "host") {
		return "当前写入范围为 host（按当前系统账户权限执行） · /permissions workspace 恢复工作区限制";
	}

	const description: string = "当前写入范围为 workspace · 区外写入及交互终端等宿主操作需审批";
	return jobs.some(isActiveHostJob) ? `${description} · /permissions workspace 回收宿主作业` : description;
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

const readOnlyTools: ReadonlySet<string> = new Set([
	"getCurrentDateTime", "listExecutions", "listFiles", "readFile", "readHistoryItem", "searchFiles", "searchHistory",
	"webSearch",
]);
const toolsWithOutcomes: ReadonlySet<string> = new Set([
	"applyPatch", "execCommand", "listFiles", "readFile", "runCode", "searchFiles", "stopExecution", "writeStdin",
]);
type TToolOutcome = Pick<IToolMessage, "status" | "exitCode" | "readOnly">;

/**
 * 把实际工具结果和 SDK 的成功交付分别解释为界面状态
 * @param name 生产工具名
 * @param output 工具交回 SDK 的结果
 */
function toolOutcome(name: string, output: unknown): TToolOutcome {
	if (!toolsWithOutcomes.has(name)) {
		return readOnlyTools.has(name) ? { status: "已完成", readOnly: true } : { status: "已完成" };
	}

	if (!(output instanceof Object) || !("status" in output)) {
		return { status: "待核实" };
	}

	switch (output.status) {
		case "ok":
			return readOnlyTools.has(name) ? { status: "已完成", readOnly: true } : { status: "已完成" };
		case "binary":
		case "applied":
			return { status: "已完成" };
		case "conflict":
			return "applied" in output && Array.isArray(output.applied) && output.applied.length > 0
				? { status: "部分完成" } : { status: "失败" };
		case "exited": {
			const code: unknown = "exitCode" in output ? output.exitCode : undefined;
			return typeof code === "number" ? { status: code === 0 ? "通过" : "失败", exitCode: code } : { status: "待核实" };
		}

		case "running":
			return { status: "已启动" };
		case "stopping":
			return { status: "回收中" };
		case "stopped":
			return { status: name === "stopExecution" ? "已完成" : "失败" };
		case "denied":
		case "unavailable":
		case "spawn_failed":
		case "cancelled":
		case "not_found":
		case "invalid_input":
		case "timed_out":
			return { status: "失败" };
	}

	return { status: "待核实" };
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
		case "tool-result": {
			const preliminary: boolean = event.preliminary === true;
			return {
				...pending,
				...(preliminary ? {} : toolOutcome(event.toolName, event.output)),
				detail: {
					label: preliminary ? "中间输出" : "输出",
					content: formatToolValue(event.output),
				},
			};
		}

		case "tool-error":
			return { ...pending, status: "失败", detail: { label: "错误", content: formatToolValue(event.error) } };
	}

	return pending;
}

/**
 * 显示执行边界记录，保留原始目标和已确认结果供用户展开
 * @param effect 记录的操作及其结算
 * @param id 本条记录的视图编号
 */
function recordedTool(effect: IRecordedEffect, id: number): IToolMessage {
	const result: unknown = effect.settlement ?? effect.result;
	return {
		id, role: "tool", name: safeText(effect.tool), input: formatToolValue(effect.target),
		...toolOutcome(effect.tool, result),
		...(result === undefined ? {} : { detail: { label: "输出", content: formatToolValue(result) } }),
	};
}

/** 将运行时的事实投影到对话、审批和终端视图 */
export class TerminalController {
	readonly #config: IOpenAIConfig;
	readonly #workspaceRoot: string;
	readonly #initialScope: TWriteScope;
	readonly #backend: IExecutionBackend | undefined;
	readonly #store: SessionStore | undefined;
	readonly #approvals: ApprovalBroker;
	readonly #listeners: Set<() => void> = new Set();
	readonly #effectIds: Map<string, number> = new Map();
	readonly #preparedDrafts: WeakMap<IFileReferenceInput, IPreparedDraft> = new WeakMap();
	#runtime: SessionRuntime;
	#unsubscribe: () => void;
	#workspaceLookup: Promise<ISessionWorkspace> | undefined;
	#gitWorkspace: ITerminalGitWorkspace | undefined;
	#inputHistory: string[] = readInputHistory();
	#messages: readonly TTerminalMessage[] = [];
	#nextId: number = 0;
	#active: IActiveView | undefined;
	#sessionPicker: readonly ISessionSummary[] | undefined;
	#sessionNotice: string | undefined;
	#transition: Promise<void> | undefined;
	#permissionStatus: string | typeof showWriteScope | undefined;
	#terminalWrites: AbortController = new AbortController();
	#exitRequested: boolean = false;
	#closing: Promise<void> | undefined;

	/**
	 * 创建控制器和最多存活到终端退出的执行会话
	 * @param config 模型网关配置
	 * @param workspaceRoot 经 CLI 解析的实际工作区
	 * @param initialScope 用户从 CLI 参数选择的初始权限
	 * @param backend 当前平台提供的本地执行后端
	 * @param store 交互入口使用的持久化会话仓库
	 */
	public constructor(
		config: IOpenAIConfig,
		workspaceRoot: string,
		initialScope: TWriteScope = "workspace",
		backend?: IExecutionBackend,
		store?: SessionStore,
	) {
		this.#config = config;
		this.#workspaceRoot = workspaceRoot;
		this.#initialScope = initialScope;
		this.#backend = backend;
		this.#store = store;
		this.#approvals = new ApprovalBroker(workspaceRoot, this.#approvalChanged.bind(this));
		this.#runtime = this.#createRuntime(initialScope);
		this.#unsubscribe = this.#runtime.subscribe(this.#receive.bind(this));
	}

	/**
	 * 打开启动参数指定的会话或选择器，普通启动先使用空白会话
	 * @param selection 可选的会话选择或精确 ID
	 */
	public async initialize(selection?: TResumeRequest): Promise<void> {
		if (selection === "list") {
			await this.#openPicker();
		} else if (selection !== undefined) {
			await this.#switchSession(selection, this.#initialScope);
		} else {
			await this.#refreshGitWorkspace();
		}
	}

	/** 关闭会话选择器，回到当前对话 */
	public dismissSessionPicker(): void {
		this.#sessionPicker = undefined;
		this.#notify();
	}

	/** 已读取的输入历史，按最近一次发送位置去重 */
	public get inputHistory(): readonly string[] {
		return this.#inputHistory;
	}

	/** 读取当前状态及作业最新进度，供渲染器重绘 */
	public snapshot(): ITerminalState {
		const scope: TWriteScope = this.#runtime.execution.scope;
		const jobs: readonly IExecutionSummary[] = this.#runtime.execution.listExecutions();
		return {
			messages: this.#messages,
			liveTools: this.#active === undefined ? [] : [...this.#active.tools.values()],
			streamingText: this.#active === undefined ? undefined : safeText(this.#active.text),
			model: safeText(this.#config.modelName),
			reasoningEffort: this.#config.reasoningEffort,
			gatewayConfigured: this.#config.apiKey.trim() !== "",
			searchAvailable: this.#config.searchApiKey !== undefined,
			workspaceRoot: safeText(this.#workspaceRoot),
			gitWorkspace: this.#gitWorkspace,
			projectInstructions: safeText(this.#runtime.projectInstructions),
			scope,
			executionAvailable: this.#runtime.execution.available,
			jobs,
			usage: this.#runtime.usage,
			contextWindow: this.#config.contextWindow,
			approval: this.#approvals.active,
			permissionStatus: this.#permissionStatus === showWriteScope
				? describeWriteScope(scope, jobs) : this.#permissionStatus,
			exitRequested: this.#exitRequested,
			sessionId: this.#runtime.sessionId,
			sessionNotice: this.#sessionNotice ?? this.#runtime.notice,
			sessionReadOnly: this.#runtime.readOnly,
			sessionSwitching: this.#transition !== undefined,
			sessionPicker: this.#sessionPicker,
			review: this.#runtime.review,
			reviewRunning: this.#runtime.reviewRunning,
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
	 * 枚举当前会话可从输入区选择的文件
	 * @param signal 选择器取消或切换时使用的取消信号
	 */
	public async fileReferencePaths(signal: AbortSignal): Promise<readonly string[]> {
		const runtime: SessionRuntime = this.#runtime;
		return listFileReferencePaths(await this.#readWorkspace(), runtime.execution, signal);
	}

	/**
	 * 读取用户当前选中的文件预览
	 * @param path 相对于引用根的路径
	 * @param signal 切换选中项或退出预览时的取消信号
	 */
	public async previewFileReference(path: string, signal: AbortSignal): Promise<IFileReferencePreview> {
		const runtime: SessionRuntime = this.#runtime;
		return previewFileReference(path, await this.#readWorkspace(), runtime.execution, signal);
	}

	/**
	 * 在编辑器提交前重读引用并确认实际输入预算
	 * @param prompt 用户准备提交的原稿
	 * @param signal 编辑器取消这次提交时使用的信号
	 */
	public async prepareFileReferences(prompt: string, signal?: AbortSignal): Promise<IFileReferenceInput | undefined> {
		const runtime: SessionRuntime = this.#runtime;
		const input: IFileReferenceInput | undefined = await prepareFileReferences(
			prompt, await this.#readWorkspace(), runtime.execution, signal,
		);
		if (input === undefined) {
			return undefined;
		}

		const prepared: IPreparedReferencedTurn = await runtime.prepareReferencedTurn(input, signal);
		if (this.#runtime !== runtime || this.#transition !== undefined || runtime.busy || runtime.readOnly ||
			this.#exitRequested || this.#approvals.active !== undefined) {
			throw new Error("会话已变化，请重新发送带引用的草稿。");
		}

		this.#preparedDrafts.set(input, { runtime, prompt, prepared });
		return input;
	}

	/**
	 * 执行已经在审阅界面明确确认的重新验证
	 * @param turnId 原命令所属的轮次
	 * @param operationId 用户在确认框中核对的操作 ID
	 */
	public async rerunVerification(turnId: string, operationId: string): Promise<void> {
		if (this.#exitRequested || this.#transition !== undefined || this.#approvals.active !== undefined) {
			throw new Error("当前会话正在切换或等待审批，暂时无法重跑。");
		}

		await this.#runtime.rerunVerification({ turnId, operationId });
	}

	/**
	 * 停止用户在审阅清单中选中的当前作业
	 * @param sessionId 后端已交回的作业 ID
	 */
	public stopVerificationJob(sessionId: string): string {
		if (this.#exitRequested || this.#transition !== undefined || this.#approvals.active !== undefined) {
			return "当前会话正在切换或等待审批。";
		}

		const result: TExecutionResult = this.#runtime.execution.stopExecution({ sessionId });
		this.#notify();
		return "sessionId" in result ? result.status === "stopping" ? "正在停止作业。" : "作业已结束。"
			: result.message;
	}

	/**
	 * 接收输入区的用户内容，优先处理无需模型的本地命令
	 * @param prompt 编辑器提交的完整文本
	 * @param references 提交前已核对的文件引用
	 */
	public async submit(prompt: string, references?: IFileReferenceInput): Promise<void> {
		if (prompt.trim() === "" || this.#exitRequested || this.#approvals.active !== undefined) {
			return;
		}

		const command: ReturnType<typeof parseTerminalCommand> = parseTerminalCommand(prompt);
		if (command !== undefined) {
			switch (command.action) {
				case "exit":
					this.requestExit();
					return;
				case "permissions":
					if (command.argumentsText.trimEnd().toLowerCase() === "workspace") {
						await this.revokeHost();
					} else {
						this.#permissionStatus = command.argumentsText === ""
							? showWriteScope
							: "可用权限命令为 /permissions workspace。";
						this.#notify();
					}

					return;
				case "status":
					await this.#runtime.checkProjectInstructions();
					return;
				case "new":
				case "resume":
					await this.#sessionCommand(command.action, command.argumentsText.trimEnd());
					return;
				case "help":
				case "home":
				case "diff":
				case "review":
					return;
			}
		}

		if (this.#runtime.busy || this.#runtime.readOnly || this.#transition !== undefined ||
			this.#sessionPicker !== undefined) {
			return;
		}

		const draft: IPreparedDraft | undefined = references === undefined
			? undefined : this.#preparedDrafts.get(references);
		if (references !== undefined) {
			if (draft?.runtime !== this.#runtime || draft.prompt !== prompt) {
				return;
			}

			this.#preparedDrafts.delete(references);
		}

		appendInputHistory(prompt);
		this.#inputHistory = deduplicateInputHistory([...this.#inputHistory, prompt]);
		if (this.#store !== undefined && this.#runtime.sessionId === undefined) {
			try {
				await this.#switchSession("first-turn", this.#runtime.execution.scope);
			} catch (error) {
				this.#reportSessionError(error);
				return;
			}

			if (!this.#canSubmitManaged()) {
				return;
			}
		}

		await this.#runtime.startTurn(prompt, draft?.prepared);
	}

	/** 取消当前模型轮次及其尚未交付的工具和审批 */
	public cancelTurn(): void {
		this.#runtime.cancelTurn();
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

		const execution: SessionRuntime["execution"] = this.#runtime.execution;
		const hadHost: boolean = execution.scope === "host" || execution.listExecutions().some(isActiveHostJob);
		this.#permissionStatus = hadHost ? "当前写入范围为 workspace，正在回收宿主作业。" : showWriteScope;
		try {
			const cleanup: Promise<void> = execution.revokeHost();
			this.#notify();
			await cleanup;
			this.#permissionStatus = hadHost ? "当前写入范围为 workspace，宿主权限已收回。" : showWriteScope;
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
		if (this.#exitRequested || this.#approvals.active !== undefined || this.#transition !== undefined) {
			return undefined;
		}

		const terminal: IExecutionTerminal | undefined = this.#runtime.execution.attachTerminal(sessionId, listener);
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

	/** 在等待切换或关闭时取得当前的退出状态 */
	#isExiting(): boolean {
		return this.#exitRequested;
	}

	/** 只有已打开持久化日志且未退出时才发送延迟的模型输入 */
	#canSubmitManaged(): boolean {
		return this.#runtime.sessionId !== undefined && !this.#isExiting();
	}

	/** 等待模型取消与本次终端会话持有的进程和文件操作退出 */
	public close(): Promise<void> {
		this.requestExit();
		this.#closing ??= this.#closePending();
		return this.#closing;
	}

	/** 等两边都结束后再交给 CLI 刷新链路与退出 */
	async #closePending(): Promise<void> {
		try {
			await this.#transition;
		} finally {
			await this.#runtime.close();
		}
	}

	/** 在界面重绘前暂停透传，丢弃已排队的旧键盘输入与自动回应 */
	#approvalChanged(): void {
		if (this.#approvals.active !== undefined) {
			this.#terminalWrites.abort();
		} else if (!this.#exitRequested && this.#transition === undefined) {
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
	 * 创建执行上下文，旧会话的授权由旧运行时负责释放
	 * @param scope 新会话明确使用的初始权限
	 * @param journal 已打开的持久化日志
	 * @param workspace 本次打开时的工作区状态
	 */
	#createRuntime(scope: TWriteScope, journal?: ISessionJournal, workspace?: ISessionWorkspace): SessionRuntime {
		const approveHost: THostApprover = this.#approvals.request.bind(this.#approvals);
		return new SessionRuntime({
			config: this.#config, workspaceRoot: this.#workspaceRoot, initialScope: scope, approveHost,
			...(this.#backend === undefined ? {} : { backend: this.#backend }),
			...(journal === undefined ? {} : { journal }),
			...(workspace === undefined ? {} : { workspace }),
		});
	}

	/** 合并正在进行的工作区查询，供界面和存储使用同一份结果 */
	#readWorkspace(): Promise<ISessionWorkspace> {
		this.#workspaceLookup ??= this.#queryWorkspace();
		return this.#workspaceLookup;
	}

	/** 读取工作区身份，提取可在欢迎页展示的 Git 字段 */
	async #queryWorkspace(): Promise<ISessionWorkspace> {
		try {
			const workspace: ISessionWorkspace = await readSessionWorkspace(this.#workspaceRoot);
			const { branch, head }: ISessionWorkspace = workspace;
			if (!this.#isExiting()) {
				this.#gitWorkspace = branch === undefined && head === undefined ? undefined : {
					...(branch === undefined ? {} : { branch: safeText(branch) }),
					...(head === undefined ? {} : { head: safeText(head) }),
				};
			}

			return workspace;
		} finally {
			this.#workspaceLookup = undefined;
		}
	}

	/** 欢迎页无需持久化身份，查询失败时仍进入空白会话 */
	async #refreshGitWorkspace(): Promise<void> {
		try {
			await this.#readWorkspace();
		} catch {
			this.#gitWorkspace = undefined;
		}
	}

	/** 按执行根加载可在本终端中续接的会话 */
	async #openPicker(): Promise<void> {
		if (this.#store === undefined) {
			return;
		}

		const workspace: ISessionWorkspace = await this.#readWorkspace();
		const sessions: readonly ISessionSummary[] = await this.#store.list(workspace);
		if (!this.#exitRequested) {
			this.#sessionNotice = undefined;
			this.#sessionPicker = sessions;
			this.#notify();
		}
	}

	/**
	 * 处理交互中的会话命令，语法或打开失败时留在当前会话
	 * @param action 命令表中的分发目标
	 * @param argumentText 去掉分隔空白后剩余的会话编号
	 */
	async #sessionCommand(action: "new" | "resume", argumentText: string): Promise<void> {
		if (this.#transition !== undefined) {
			return;
		}

		try {
			if (action === "new") {
				if (argumentText !== "") {
					throw new Error("用法：/new");
				}

				await this.#switchSession("new", "workspace");
			} else if (argumentText === "") {
				await this.#openPicker();
			} else {
				await this.#switchSession({ id: argumentText }, "workspace");
			}
		} catch (error) {
			this.#reportSessionError(error);
		}
	}

	/**
	 * 让会话打开错误在当前终端可见
	 * @param error 会话仓库或运行时返回的错误
	 */
	#reportSessionError(error: unknown): void {
		this.#sessionNotice = error instanceof Error ? error.message : "无法打开会话。";
		this.#notify();
	}

	/**
	 * 串行切换会话，并在完成前暂停终端输入
	 * @param destination 新空白会话、首次提交或精确恢复的目标
	 * @param scope 用户文档允许的新会话起始写入范围
	 */
	async #switchSession(destination: TSessionDestination, scope: TWriteScope): Promise<void> {
		if (this.#exitRequested || this.#store === undefined) {
			return;
		}

		const id: string | undefined = typeof destination === "object" ? destination.id : undefined;
		if (id !== undefined && id === this.#runtime.sessionId && !this.#runtime.readOnly) {
			this.dismissSessionPicker();
			return;
		}

		const change: Promise<void> = destination === "new"
			? this.#replaceRuntime(scope) : this.#openSession(this.#store, id, scope);
		this.#transition = change;
		this.#terminalWrites.abort();
		this.#notify();
		try {
			await change;
		} finally {
			this.#transition = undefined;
			if (!this.#isExiting() && this.#approvals.active === undefined) {
				this.#terminalWrites = new AbortController();
			}

			this.#notify();
		}
	}

	/**
	 * 校验目标会话可打开，再等待旧轮次与作业完整关闭
	 * @param store 当前运行使用的会话存储
	 * @param id 指定已有会话时的精确编号
	 * @param scope 新打开的执行会话的初始许可
	 */
	async #openSession(store: SessionStore, id: string | undefined, scope: TWriteScope): Promise<void> {
		const workspace: ISessionWorkspace = await this.#readWorkspace();
		// 同一个会话因本地写入故障进入只读时，先交还旧的写入权再重查日志
		if (id !== undefined && id === this.#runtime.sessionId) {
			await this.#runtime.close();
		}

		const journal: ISessionJournal = id === undefined ? await store.create(workspace) : await store.open(workspace, id);
		await this.#replaceRuntime(scope, journal, workspace);
	}

	/**
	 * 止住旧运行时再切换视图，未开始的新会话只创建内存状态
	 * @param scope 新会话的起始权限
	 * @param journal 首次提交或恢复时打开的日志，空白状态可省略
	 * @param workspace 打开日志时的工作区信息
	 */
	async #replaceRuntime(scope: TWriteScope, journal?: ISessionJournal, workspace?: ISessionWorkspace): Promise<void> {
		let installed: boolean = false;
		try {
			if (this.#isExiting()) {
				return;
			}

			await Promise.all([this.#runtime.close(), journal === undefined ? this.#refreshGitWorkspace() : undefined]);
			if (this.#isExiting()) {
				return;
			}

			const replacement: SessionRuntime = this.#createRuntime(scope, journal, workspace);
			this.#unsubscribe();
			this.#runtime = replacement;
			this.#unsubscribe = replacement.subscribe(this.#receive.bind(this));
			installed = true;
			this.#sessionPicker = undefined;
			this.#sessionNotice = undefined;
			this.#permissionStatus = undefined;
			this.#restoreDisplay();
		} finally {
			if (!installed) {
				await journal?.close();
			}
		}
	}

	/** 用已持久化的用户输入、操作和轮次结局恢复对话界面 */
	#restoreDisplay(): void {
		this.#messages = [];
		this.#effectIds.clear();
		this.#active = undefined;
		for (const turn of this.#runtime.recovery.turns) {
			if (turn.rerunOf !== undefined) {
				continue;
			}

			this.#appendText("user", turn.prompt);
			for (const effect of turn.effects.values()) {
				const tool: IToolMessage = recordedTool(effect, this.#nextId++);
				this.#messages = [...this.#messages, unsettledEffect(effect) ? { ...tool, status: "待核实" } : tool];
			}

			const finish: typeof turn.finish = turn.finish;
			this.#appendText(
				finish?.status === "completed" ? "assistant" : finish?.status === "failed" ? "error" : "cancelled",
				finish?.text ?? "本轮中断。已保存的结果可以展开，缺失结果的操作需要核对。",
			);
		}
	}

	/**
	 * 将运行时的事实投影到稳定的消息行
	 * @param event 当前会话发出的一条事件
	 */
	#receive(event: TRuntimeEvent): void {
		const active: IActiveView | undefined = this.#active;
		switch (event.type) {
			case "turn.started":
				this.#appendText("user", event.prompt);
				this.#active = { id: event.id, tools: new Map(), confirmed: new Set(), text: "" };
				break;
			case "token":
				if (active !== undefined) {
					active.text += event.text;
				}

				break;
			case "tool":
				if (active !== undefined && !active.confirmed.has(event.event.toolCallId)) {
					const id: number = active.tools.get(event.event.toolCallId)?.id ?? this.#nextId++;
					active.tools.set(event.event.toolCallId, toToolMessage(event.event, id));
				}

				break;
			case "effect":
				this.#receiveEffect(event, active);
				break;
			case "turn.finished":
				this.#active = undefined;
				if (active !== undefined) {
					const tools: IToolMessage[] = [];
					for (const tool of active.tools.values()) {
						tools.push(tool.status === "执行中" ? { ...tool, status: "待核实" } : tool);
					}

					this.#messages = [...this.#messages, ...tools];
				}

				this.#appendText(
					event.status === "completed" ? "assistant" : event.status === "failed" ? "error" : "cancelled",
					event.text,
				);
				break;
			case "update":
				break;
		}

		this.#notify();
	}

	/**
	 * 保留后端确认的结果，晚到的作业更新原先的工具行
	 * @param event 可信执行边界确认的操作
	 * @param active 当前仍能接收实时工具事件的轮次
	 */
	#receiveEffect(event: Extract<TRuntimeEvent, { type: "effect" }>, active: IActiveView | undefined): void {
		const key: string = event.toolCallId ?? event.id;
		if (active?.id === event.turnId) {
			const id: number = this.#effectIds.get(event.id) ?? active.tools.get(key)?.id ?? this.#nextId++;
			this.#effectIds.set(event.id, id);
			const message: IToolMessage = recordedTool({
				id: event.id, tool: event.intent.tool, target: event.intent, result: event.result,
			}, id);
			active.tools.set(key, event.result === undefined ? { ...message, status: "执行中" } : message);
			if (event.result !== undefined) {
				active.confirmed.add(key);
			}

			return;
		}

		const id: number | undefined = this.#effectIds.get(event.id);
		const index: number = this.#messages.findIndex(function matches(message: TTerminalMessage): boolean {
			return message.id === id;
		});
		if (id !== undefined && index >= 0) {
			const next: TTerminalMessage[] = [...this.#messages];
			next[index] = recordedTool({
				id: event.id, tool: event.intent.tool, target: event.intent, result: event.result,
			}, id);
			this.#messages = next;
		}
	}

	/** 通知渲染器获取新的同步快照 */
	#notify(): void {
		for (const listener of this.#listeners) {
			listener();
		}
	}
}
