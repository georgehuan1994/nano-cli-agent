import { randomUUID } from "node:crypto";
import { inspect, stripVTControlCharacters } from "node:util";

import { captureToolText } from "../agent/context/sessionHistory.js";
import type { THostApprover } from "../agent/execution/session.js";
import type {
	IExecutionBackend, IExecutionSummary, IExecutionTerminal, TExecutionResult, TTerminalEvent, TWriteScope,
} from "../agent/execution/types.js";
import type { IModelSelection, ModelProfiles } from "../agent/profiles.js";
import type { TToolEvent } from "../agent/runAgent.js";
import {
	hasFileReferences, type IFileReferenceInput, type IFileReferencePreview, listFileReferencePaths,
	prepareFileReferences, previewFileReference,
} from "../agent/sessions/fileReferences.js";
import type { IPlanState } from "../agent/sessions/plan.js";
import { type IRecordedEffect, unsettledEffect } from "../agent/sessions/recovery.js";
import type { ISessionReview } from "../agent/sessions/review.js";
import {
	type IPreparedReferencedTurn, SessionRuntime, type TInputDecision, type TRuntimeEvent,
} from "../agent/sessions/runtime.js";
import {
	type IRecentProject, type ISessionJournal, type ISessionSummary, type ISessionWorkspace, readSessionWorkspace,
	type SessionStore,
} from "../agent/sessions/store.js";
import { toolOutcome } from "../agent/tools/catalog.js";
import { formatDoctorResult, runDoctor } from "../doctor.js";
import type { TResumeRequest } from "../interactiveOptions.js";
import {
	DEFAULT_TERMINAL_WINDOW_SIZE, type ITerminalWindowSize, MAX_TERMINAL_WINDOW_DIMENSION, parseTerminalWindowSize,
	type TerminalWindowSettings,
} from "../terminalWindowSettings.js";
import type { IOpenAIConfig, ITokenUsageInfo, TReasoningEffort } from "../types.js";
import { ApprovalBroker, displayText, type IApprovalView, type TApprovalDecision } from "./approvals.js";
import { CatalogSettings, type ICatalogPage } from "./catalogSettings.js";
import { appendInputHistory, deduplicateInputHistory, readInputHistory } from "./inputHistory.js";
import { openUserSettingsInEditor } from "./settingsEditor.js";
import type { ITerminalChoice } from "./terminalChoice.js";
import { parseTerminalCommand, type TTerminalAction } from "./terminalCommands.js";
import type { ISettingsItem } from "./terminalSettings.js";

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
	/** 当前轮次的模型是否启用了提供商网页搜索 */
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
	/** 当前会话只允许结构化只读探索 */
	readonly planning?: boolean;
	/** 等待产品回答或等待用户检查当前计划 */
	readonly planBlocked?: boolean;
	/** 配置无效时保留编辑稿，允许先通过模型命令修复 */
	readonly modelError?: string | undefined;
	/** 当前会话与 profile 的修订号，防止预检期间先切走再切回 */
	readonly modelRevision?: number;
	/** 当前需要用户选择或阅读的本地面板 */
	readonly choice?: ITerminalChoice | undefined;
	/** 因输入超限而未完成，可恢复到编辑区的原始草稿 */
	readonly failedDraft?: IFailedDraft | undefined;
}

export interface IModelInput {
	/** 由编辑器为本次主动提交生成的身份 */
	readonly inputId: string;
	/** 编辑器中的原文，引用展开内容另传 */
	readonly prompt: string;
	/** 按下 Enter 时的会话，未保存时为空 */
	readonly sessionId: string | undefined;
	/** 用户确认发送时看到的执行根 */
	readonly workspaceRoot: string;
	/** 预检开始时的模型选择修订号 */
	readonly modelRevision: number;
	/** 起草时使用只读规划模式 */
	readonly planning: boolean;
	/** 原稿预检时读取的引用，发送前核对其归属 */
	readonly references?: IFileReferenceInput | undefined;
	/** 编辑器已修改或撤回当前版本时取消等待接纳 */
	readonly signal?: AbortSignal;
}

interface IFailedDraft {
	/** 发生超限的轮次，防止重复恢复 */
	readonly turnId: string;
	/** 用户发送前的原始编辑内容 */
	readonly text: string;
}

interface IPreparedDraft {
	/** 只有当前运行时可以使用准备后的材料 */
	readonly runtime: SessionRuntime;
	/** 输入区确认发送的原稿快照 */
	readonly prompt: string;
	/** 已固定文件和规则的展开内容 */
	readonly prepared: IPreparedReferencedTurn;
	/** 预检期间使用的模型选择和预算世代 */
	readonly modelRevision: number;
}

type TProfileLoader = (root: string) => Promise<ModelProfiles>;
type TCollaborationAction = Extract<TTerminalAction, "plan" | "model" | "settings" | "projects" | "rename" |
	"archive" | "doctor">;

interface ILocalChoice extends ITerminalChoice {
	/** 用户确认选项或提交编辑内容时执行的本地操作 */
	readonly pick?: (index: number, answer?: string) => void | Promise<void>;
	/** 按 Esc 后返回上一级设置页面 */
	readonly back?: () => void;
}

type TModelPickerTarget = "session" | "default";

interface IModelPickerItem {
	/** 用户设置中的稳定模型名称 */
	readonly name: string;
	/** 用于展示的模型与网关信息 */
	readonly model: IModelSelection;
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
	/** 来自对话编辑器的原始用户输入 */
	readonly draft: string | undefined;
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

const approvalLabels: Readonly<Record<TApprovalDecision, string>> = {
	once: "仅本次", session: "本会话", deny: "拒绝",
};

const modelSources: Readonly<Record<IModelSelection["source"], string>> = {
	session: "当前会话", argument: "--profile", environment: "NCA_PROFILE", project: "项目默认",
	user: "用户设置", fixed: "启动配置",
};

/**
 * 整理可展示的模型元数据和来源，凭据只显示配置状态
 * @param selection 已解析的模型选择
 */
function describeModel(selection: IModelSelection): string {
	const config: IOpenAIConfig | undefined = selection.config;
	const source: string = modelSources[selection.source];
	if (config === undefined) {
		return [selection.provider, selection.modelName, `${source} · ${selection.error ?? "缺少模型配置"}`]
			.filter(Boolean).join("\n");
	}

	return [`模型 ${config.modelName}${selection.provider === undefined ? "" : ` · ${selection.provider}`}`,
		`端点 ${config.baseURL}`,
		`推理档位 ${config.reasoningEffort ?? "网关默认"}`,
		`上下文 ${config.contextWindow === undefined ? "未配置" : String(config.contextWindow)}`,
		`网关凭据 ${config.apiKey.trim() === "" ? "未配置" : "已配置"} · ${source}`,
		...(selection.sourcePath === undefined ? [] : [selection.sourcePath]),
	].join("\n");
}

/**
 * 将模型选择变成简短标签，缺少凭据时仍可辨认模型
 * @param selection 已解析的模型信息
 */
function modelLabel(selection: IModelSelection): string {
	const name: string = selection.label ?? selection.name ?? selection.modelName ?? selection.config?.modelName ?? "待配置";
	const effort: string | undefined = selection.reasoningEffort ?? selection.config?.reasoningEffort;
	return effort === undefined ? name : `${name} · ${effort}`;
}

/**
 * 用公开的模型状态提示正确的凭据配置入口
 * @param selection 下一轮请求使用的模型
 */
function modelError(selection: IModelSelection): string | undefined {
	return selection.credentialState === "missing" || selection.credentialState === "invalid"
		? `请在 /settings › 提供商与模型 › ${selection.provider ?? "当前网关"} › 编辑网关 中配置 API Key。`
		: selection.error;
}

/**
 * 用相同的口径报告模型原生网页搜索状态
 * @param selection 当前轮次或下一轮的模型
 */
function modelSearchStatus(selection: IModelSelection): string {
	if (selection.config?.webSearch === true) {
		return "可用";
	}

	if (selection.config === undefined) {
		return "模型不可用";
	}

	return selection.searchSupported === true ? "已关闭" : "此模型不支持原生搜索";
}

/**
 * 按提供商和模型名称排列，确保同一个网关的模型相邻
 * @param left 用于比较的第一个模型
 * @param right 用于比较的第二个模型
 */
function comparePickerModels(left: IModelPickerItem, right: IModelPickerItem): number {
	const providerOrder: number = (left.model.provider ?? "").localeCompare(right.model.provider ?? "");
	if (providerOrder !== 0) {
		return providerOrder;
	}

	const modelOrder: number = (left.model.label ?? left.name).localeCompare(right.model.label ?? right.name);
	return modelOrder === 0 ? left.name.localeCompare(right.name) : modelOrder;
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
	readonly #fixedConfig: IOpenAIConfig | undefined;
	readonly #loadProfiles: TProfileLoader | undefined;
	#profiles: ModelProfiles | undefined;
	#workspaceRoot: string;
	readonly #initialScope: TWriteScope;
	readonly #backend: IExecutionBackend | undefined;
	readonly #store: SessionStore | undefined;
	readonly #windowSettings: TerminalWindowSettings | undefined;
	#approvals: ApprovalBroker;
	readonly #listeners: Set<() => void> = new Set();
	readonly #effectIds: Map<string, number> = new Map();
	readonly #preparedDrafts: WeakMap<IFileReferenceInput, IPreparedDraft> = new WeakMap();
	#runtime: SessionRuntime;
	#unsubscribe: () => void;
	#workspaceLookup: Promise<ISessionWorkspace> | undefined;
	#gitWorkspace: ITerminalGitWorkspace | undefined;
	#inputHistory: string[];
	#messages: readonly TTerminalMessage[] = [];
	#nextId: number = 0;
	#active: IActiveView | undefined;
	#sessionPicker: readonly ISessionSummary[] | undefined;
	#sessionNotice: string | undefined;
	#transition: Promise<void> | undefined;
	#permissionStatus: string | typeof showWriteScope | undefined;
	#lastRevocation: string | undefined;
	#lastApproval: TApprovalDecision | undefined;
	#choice: ILocalChoice | undefined;
	#pendingChoice: string | undefined;
	#nextChoice: number = 0;
	#dismissedPlan: string | undefined;
	#profileOverride: string | undefined;
	#effortOverride: TReasoningEffort | undefined;
	#modelRevision: number = 0;
	#activeModel: IModelSelection | undefined;
	#usageModel: IModelSelection | undefined;
	#submittedDraft: string | undefined;
	#failedDraft: IFailedDraft | undefined;
	#terminalWrites: AbortController = new AbortController();
	#exitRequested: boolean = false;
	#closing: Promise<void> | undefined;

	/**
	 * 创建控制器和最多存活到终端退出的执行会话
	 * @param config 固定模型网关配置或支持工作区选择的 profile 集合
	 * @param workspaceRoot 经 CLI 解析的实际工作区
	 * @param initialScope 用户从 CLI 参数选择的初始权限
	 * @param backend 当前平台提供的本地执行后端
	 * @param store 交互入口使用的持久化会话仓库
	 * @param loadProfiles 切换执行根时重新解析项目默认配置
	 * @param windowSettings Windows 独立窗口使用的用户级尺寸设置
	 */
	public constructor(
		config: IOpenAIConfig | ModelProfiles,
		workspaceRoot: string,
		initialScope: TWriteScope = "workspace",
		backend?: IExecutionBackend,
		store?: SessionStore,
		loadProfiles?: TProfileLoader,
		windowSettings?: TerminalWindowSettings,
	) {
		this.#fixedConfig = "resolve" in config ? undefined : config;
		this.#profiles = "resolve" in config ? config : undefined;
		this.#loadProfiles = loadProfiles;
		this.#workspaceRoot = workspaceRoot;
		this.#inputHistory = readInputHistory(workspaceRoot);
		this.#initialScope = initialScope;
		this.#backend = backend;
		this.#store = store;
		this.#windowSettings = windowSettings;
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

	/**
	 * 关闭当前面板，Plan 的问题和草案仍可从命令或重启后返回
	 * @param id 已显示的操作标识
	 */
	public dismissChoice(id: string): void {
		if (this.#pendingChoice === id) {
			return;
		}

		if (this.#choice?.id === id) {
			const back: ILocalChoice["back"] = this.#choice.back;
			if (back !== undefined) {
				back();
				return;
			}

			this.#choice = undefined;
		} else if (this.#planChoice(this.#runtime.plan)?.id === id) {
			this.#dismissedPlan = id;
		}

		this.#notify();
	}

	/**
	 * 处理已经显示且由用户确认为当前卡片的选项
	 * @param id 用户看到的面板标识
	 * @param index 面板中的选项位置
	 * @param answer 用户提交的自由文本
	 */
	public async choose(id: string, index: number, answer?: string): Promise<void> {
		const local: ILocalChoice | undefined = this.#choice;
		const runtime: SessionRuntime = this.#runtime;
		const current: ITerminalChoice | undefined = local ?? this.#planChoice(runtime.plan);
		if (current?.id !== id || current.options[index] === undefined || this.#isExiting() ||
			this.#transition !== undefined || this.#approvals.active !== undefined || this.#pendingChoice === id) {
			return;
		}

		if (local?.menu !== undefined) {
			await this.#chooseSettings(local, index, answer);
			return;
		}

		try {
			this.#sessionNotice = undefined;
			if (local === undefined) {
				await this.#choosePlan(runtime, index, answer);
			} else {
				this.#choice = undefined;
				this.#notify();
				await local.pick?.(index, answer);
			}
		} catch (error) {
			this.#reportSessionError(error);
		}
	}

	/**
	 * 保持页面对齐，等待文件操作完成后再切换页面或显示错误
	 * @param choice 已由用户确认的设置页面
	 * @param index 用户确认的原始列表索引
	 * @param answer 正在编辑的设置值
	 */
	async #chooseSettings(choice: ILocalChoice, index: number, answer?: string): Promise<void> {
		this.#pendingChoice = choice.id;
		try {
			await choice.pick?.(index, answer);
		} catch (error) {
			if (choice === this.#choice) {
				this.#publishSettings({ ...choice, menu: {
					...choice.menu, selected: index,
					...(answer === undefined || choice.menu?.secretInput === true ? {} : { editValue: answer }),
					notice: error instanceof Error ? error.message : "无法更新设置。",
				} });
			}
		} finally {
			if (this.#pendingChoice === choice.id) {
				this.#pendingChoice = undefined;
			}
		}
	}

	/**
	 * 恢复归档状态，保留选中项目和现有的日志锁规则
	 * @param id 会话选择器中已经确认的归档会话
	 */
	public async unarchiveSession(id: string): Promise<void> {
		const store: SessionStore | undefined = this.#store;
		/**
		 * 验证当前选择器确实包含用户选中的归档记录
		 * @param entry 列表中可操作的会话摘要
		 */
		function isSelectedArchive(entry: ISessionSummary): boolean {
			return entry.id === id && entry.archived === true;
		}

		if (store === undefined || this.#transition !== undefined || this.#isExiting() ||
			this.#sessionPicker?.some(isSelectedArchive) !== true) {
			return;
		}

		try {
			if (id === this.#runtime.sessionId) {
				this.#runtime.updatePreferences({ archived: false });
			} else {
				const journal: ISessionJournal = await store.open(await this.#readWorkspace(), id);
				try {
					journal.append({ type: "session.preferences", preferences: { archived: false } });
				} finally {
					await journal.close();
				}
			}

			await this.#openPicker();
		} catch (error) {
			this.#reportSessionError(error);
		}
	}

	/** 已读取的输入历史，按最近一次发送位置去重 */
	public get inputHistory(): readonly string[] {
		return this.#inputHistory;
	}

	/** 读取当前状态及作业最新进度，供渲染器重绘 */
	public snapshot(): ITerminalState {
		const scope: TWriteScope = this.#runtime.execution.scope;
		const jobs: readonly IExecutionSummary[] = this.#runtime.execution.listExecutions();
		const plan: IPlanState = this.#runtime.plan;
		const nextModel: IModelSelection = this.#modelSelection();
		const shown: IModelSelection = this.#activeModel ?? nextModel;
		const model: IOpenAIConfig | undefined = shown.config;
		return {
			messages: this.#messages,
			liveTools: this.#active === undefined ? [] : [...this.#active.tools.values()],
			streamingText: this.#active === undefined ? undefined : safeText(this.#active.text),
			model: safeText(model?.modelName ?? shown.modelName ?? "待配置"),
			reasoningEffort: shown.reasoningEffort ?? model?.reasoningEffort,
			gatewayConfigured: (model?.apiKey.trim() ?? "") !== "",
			searchAvailable: model?.webSearch === true,
			workspaceRoot: safeText(this.#workspaceRoot),
			gitWorkspace: this.#gitWorkspace,
			projectInstructions: safeText(this.#runtime.projectInstructions),
			scope,
			executionAvailable: this.#runtime.execution.available,
			jobs,
			usage: this.#usageModel?.name === shown.name ? this.#runtime.usage : undefined,
			contextWindow: model?.contextWindow,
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
			planning: plan.active,
			planBlocked: plan.question !== undefined || plan.answer !== undefined || plan.proposal !== undefined,
			modelError: modelError(nextModel),
			modelRevision: this.#modelRevision,
			choice: this.#choiceView() ?? this.#planChoice(plan),
			failedDraft: this.#failedDraft,
		};
	}

	/** 只发布可渲染的设置数据，操作回调及草稿由控制器保管 */
	#choiceView(): ITerminalChoice | undefined {
		const choice: ILocalChoice | undefined = this.#choice;
		return choice === undefined ? undefined : { id: choice.id, title: choice.title, options: choice.options,
			...(choice.text === undefined ? {} : { text: choice.text }),
			...(choice.menu === undefined ? {} : { menu: choice.menu }),
			...(choice.freeTextIndex === undefined ? {} : { freeTextIndex: choice.freeTextIndex }),
			...(choice.freeTextPlaceholder === undefined ? {} : { freeTextPlaceholder: choice.freeTextPlaceholder }) };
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
	 * 在编辑器提交前重读引用或准备普通文本，核对实际输入预算
	 * @param prompt 用户准备提交的原稿
	 * @param signal 编辑器取消这次提交时使用的信号
	 */
	public async prepareFileReferences(prompt: string, signal?: AbortSignal): Promise<IFileReferenceInput | undefined> {
		const runtime: SessionRuntime = this.#runtime;
		const modelRevision: number = this.#modelRevision;
		const planning: boolean = runtime.plan.active;
		const input: IFileReferenceInput | undefined = hasFileReferences(prompt)
			? await prepareFileReferences(prompt, await this.#readWorkspace(), runtime.execution, signal)
			: this.#modelSelection().config?.contextWindow === undefined ? undefined : { input: prompt, references: [] };
		if (input === undefined) {
			return undefined;
		}

		const prepared: IPreparedReferencedTurn = await runtime.prepareReferencedTurn(input, signal);
		if (this.#runtime !== runtime || this.#modelRevision !== modelRevision || runtime.plan.active !== planning ||
			this.#transition !== undefined || runtime.busy || runtime.readOnly ||
			this.#exitRequested || this.#approvals.active !== undefined || this.#sessionPicker !== undefined ||
			runtime.plan.question !== undefined || runtime.plan.answer !== undefined || runtime.plan.proposal !== undefined) {
			throw new Error("会话已变化，请重新发送带引用的草稿。");
		}

		this.#preparedDrafts.set(input, { runtime, prompt, prepared, modelRevision });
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
						if (command.argumentsText === "") {
							this.#showPermissions();
						}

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
				case "plan":
				case "model":
				case "settings":
				case "projects":
				case "rename":
				case "archive":
				case "doctor":
					await this.#collaborationCommand(command.action, command.argumentsText.trim());
					return;
				case "help":
				case "home":
				case "diff":
				case "review":
					return;
			}
		}

		// 兼容需要等到轮次结束的调用方，编辑器直接消费接纳决定
		const decision: TInputDecision = await this.submitInput({
			inputId: randomUUID(), prompt, references, sessionId: this.#runtime.sessionId,
			workspaceRoot: safeText(this.#workspaceRoot), modelRevision: this.#modelRevision,
			planning: this.#runtime.plan.active,
		});
		if (decision.status === "started") {
			await decision.completion;
		}
	}

	/**
	 * 在预检结束及首轮创建日志后重新核对输入所属的会话和模型
	 * @param input 按下 Enter 时冻结的发送条件
	 */
	#inputChanged(input: IModelInput): boolean {
		return input.signal?.aborted === true || this.#isExiting() || this.#transition !== undefined ||
			this.#sessionPicker !== undefined || this.#approvals.active !== undefined ||
			input.modelRevision !== this.#modelRevision || input.workspaceRoot !== safeText(this.#workspaceRoot) ||
			input.planning !== this.#runtime.plan.active;
	}

	/**
	 * 只将当前版本的普通输入交给运行时，接纳后即可继续编辑下一条
	 * @param input 发送时的会话、原稿和预检快照
	 */
	public async submitInput(input: IModelInput): Promise<TInputDecision> {
		const { inputId, prompt, references }: IModelInput = input;
		const runtime: SessionRuntime = this.#runtime;
		if (inputId.trim() === "" || prompt.trim() === "" || parseTerminalCommand(prompt) !== undefined) {
			return { status: "rejected", inputId, reason: "请输入有效的模型消息。" };
		}

		if (input.sessionId !== runtime.sessionId || this.#inputChanged(input)) {
			return { status: "rejected", inputId, reason: "草稿、会话或模型已变化，请核对后重新发送。" };
		}

		const selection: IModelSelection = this.#modelSelection();
		if (selection.config === undefined) {
			return { status: "rejected", inputId, reason: modelError(selection) ?? "当前模型配置不可用。" };
		}

		const draft: IPreparedDraft | undefined = references === undefined
			? undefined : this.#preparedDrafts.get(references);
		if (references !== undefined) {
			if (draft?.runtime !== runtime || draft.prompt !== prompt || draft.modelRevision !== this.#modelRevision) {
				return { status: "rejected", inputId, reason: "文件引用预检已过期，请重新发送。" };
			}

			this.#preparedDrafts.delete(references);
		}

		if (this.#store !== undefined && runtime.sessionId === undefined) {
			try {
				await this.#switchSession("first-turn", runtime.execution.scope);
			} catch (error) {
				return { status: "rejected", inputId, reason: error instanceof Error ? error.message : "无法创建会话。" };
			}

			if (this.#runtime.sessionId === undefined || this.#inputChanged(input)) {
				return { status: "rejected", inputId, reason: "创建会话期间输入已失效，请重新发送。" };
			}
		}

		try {
			this.#submittedDraft = prompt;
			return this.#runtime.submitInput(inputId, prompt, draft?.prepared);
		} finally {
			this.#submittedDraft = undefined;
		}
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
		if (this.#exitRequested || !this.#approvals.decide(id, decision)) {
			return false;
		}

		this.#lastApproval = decision;
		this.#notify();
		return true;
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

		if (typeof this.#permissionStatus === "string") {
			this.#lastRevocation = this.#permissionStatus;
		}

		this.#notify();
	}

	/**
	 * 连接真实用户选中的宿主终端作业，审批期间阻断输入与自动响应
	 * @param sessionId 用户选中的活动作业
	 * @param listener 原始 PTY 数据和关闭事件的接收者
	 */
	public attachTerminal(sessionId: string, listener: (event: TTerminalEvent) => void): IExecutionTerminal | undefined {
		if (this.#exitRequested || this.#approvals.active !== undefined || this.#transition !== undefined ||
			this.#runtime.plan.active) {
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
			if (current.aborted || this.#runtime.plan.active) {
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

	/** 解析本轮启动时应使用的 profile，旧调用者仍可传入固定配置 */
	#modelSelection(): IModelSelection {
		const name: string | undefined = this.#runtime.preferences.profile ?? this.#profileOverride;
		const effort: TReasoningEffort | "" | undefined = this.#runtime.preferences.reasoningEffort ?? this.#effortOverride;
		return this.#profiles?.resolve(name, effort === "" ? undefined : effort) ?? {
			source: "fixed", ...(this.#fixedConfig === undefined ? {} : { config: this.#fixedConfig }),
		};
	}

	/**
	 * 用新的确认编号发布设置页面
	 * @param choice 设置页面内容及用户动作
	 */
	#publishSettings(choice: Omit<ILocalChoice, "id">): void {
		this.#choice = { ...choice, id: `local-${String(this.#nextChoice++)}` };
		this.#notify();
	}

	/**
	 * 打开只读本地面板，保留对话输入状态
	 * @param title 面板名称
	 * @param text 供终端分页展示的正文
	 */
	#showInformation(title: string, text: string): void {
		this.#choice = { id: `local-${String(this.#nextChoice++)}`, title, text, options: ["返回"] };
		this.#notify();
	}

	/** 展示当前模式、授权历史以及可撤销的宿主作业 */
	#showPermissions(): void {
		const jobs: readonly IExecutionSummary[] = this.#runtime.execution.listExecutions();
		let activeHost: number = 0;
		for (const job of jobs) {
			if (isActiveHostJob(job)) {
				activeHost++;
			}
		}

		this.#showInformation("执行权限", [
			`模式 ${this.#runtime.plan.active ? "Plan（只读）" : "执行"}`,
			describeWriteScope(this.#runtime.execution.scope, jobs),
			`最近审批 ${this.#lastApproval === undefined ? "无" : approvalLabels[this.#lastApproval]}`,
			`活动宿主作业 ${String(activeHost)}`,
			...(this.#lastRevocation === undefined ? [] : [this.#lastRevocation]),
		].join("\n"));
	}

	/**
	 * 将可恢复的 Plan 状态映射到当前应显示的问答或审阅卡
	 * @param plan 当前会话的计划状态
	 */
	#planChoice(plan: IPlanState): ITerminalChoice | undefined {
		if (!plan.active || this.#runtime.busy || this.#runtime.readOnly || this.#sessionPicker !== undefined) {
			return undefined;
		}

		let choice: ITerminalChoice | undefined;
		if (plan.question !== undefined) {
			choice = {
				id: `question-${plan.question.id}`, title: "Plan · 等待回答", text: plan.question.prompt,
				options: [...plan.question.options, "自由输入", "取消问题"], freeTextIndex: plan.question.options.length,
			};
		} else if (plan.answer !== undefined) {
			choice = {
				id: `answer-${plan.answer.questionId}`, title: "Plan · 回答已保存", text: plan.answer.text,
				options: ["继续规划"],
			};
		} else if (plan.proposal !== undefined) {
			const { version, goal, steps, acceptance }: NonNullable<IPlanState["proposal"]> = plan.proposal;
			const text: string = [goal, "", "步骤", ...steps, "", "验收", ...acceptance].join("\n");
			choice = {
				id: `proposal-${this.#runtime.sessionId ?? "local"}-${String(version)}`,
				title: `Plan · 版本 ${String(version)}`, text,
				options: ["修订", "批准并实施", "退出 Plan"],
			};
		}

		return choice?.id === this.#dismissedPlan ? undefined : choice;
	}

	/**
	 * 处理用户针对当前 Plan 卡片作出的决定
	 * @param runtime 生成本卡片的运行时
	 * @param index 当前卡片的选项位置
	 * @param answer 自由输入项中提交的回答
	 */
	async #choosePlan(runtime: SessionRuntime, index: number, answer: string | undefined): Promise<void> {
		const plan: IPlanState = runtime.plan;
		if (plan.question !== undefined) {
			const freeText: number = plan.question.options.length;
			const value: string | undefined = index === freeText ? answer : plan.question.options[index];
			if (index !== freeText || (value?.trim() ?? "") !== "") {
				await runtime.answerPlanQuestion(plan.question.id, value);
			}
		} else if (plan.answer !== undefined) {
			await runtime.continuePlanAnswer();
		} else if (plan.proposal !== undefined) {
			if (index === 0) {
				runtime.revisePlan(plan.proposal.version);
			} else if (index === 1) {
				await runtime.approvePlan(plan.proposal.version);
			} else {
				runtime.exitPlan();
			}
		}
	}

	/**
	 * 分发本地协作命令，将验证失败显示在当前会话
	 * @param action 指令表中声明的协作入口
	 * @param argument 用户提供的原始参数去除外侧空白后的值
	 */
	async #collaborationCommand(action: TCollaborationAction, argument: string): Promise<void> {
		if (this.#transition !== undefined) {
			return;
		}

		this.#sessionNotice = undefined;
		try {
			switch (action) {
				case "plan":
					await this.#planCommand(argument);
					break;
				case "model":
					if (argument === "") {
						this.#openModels();
					} else {
						this.#selectModel(argument);
					}

					break;
				case "settings":
					this.#showSettings();
					break;
				case "projects":
					await this.#openProjects();
					break;
				case "rename":
				case "archive":
					await this.#sessionPreferences(action, argument);
					break;
				case "doctor":
					await this.#diagnose(argument);
					break;
			}
		} catch (error) {
			this.#reportSessionError(error);
		}
	}

	/**
	 * 创建可恢复的规划状态，已有计划时返回其审阅面板
	 * @param argument 可选的退出操作
	 */
	async #planCommand(argument: string): Promise<void> {
		if (argument !== "" && argument !== "exit") {
			throw new Error("用法：/plan 或 /plan exit。");
		}

		if (argument === "exit") {
			this.#runtime.exitPlan();
			return;
		}

		if (!this.#runtime.plan.active) {
			if (this.#store !== undefined && this.#runtime.sessionId === undefined) {
				await this.#switchSession("first-turn", this.#runtime.execution.scope);
			}

			if (this.#isExiting()) {
				return;
			}

			this.#runtime.enterPlan();
		}

		this.#choice = undefined;
		this.#dismissedPlan = undefined;
		this.#sessionPicker = undefined;
		this.#notify();
	}

	/**
	 * 打开可筛选的模型列表，从当前模型开始浏览
	 * @param fromSettings 是否从设置首页进入
	 * @param target 将选择保存到当前会话或用户设置
	 * @param selected 从推理档位返回时应高亮的原列表索引
	 */
	#openModels(fromSettings: boolean = false, target: TModelPickerTarget = "session", selected?: number): void {
		const profiles: ModelProfiles | undefined = this.#profiles;
		const next: IModelSelection = this.#modelSelection();
		const hasOverride: boolean = target === "session" && next.source === "session";
		const models: IModelPickerItem[] = [];
		if (profiles !== undefined) {
			for (const name of profiles.list()) {
				models.push({ name, model: profiles.select(name) });
			}
		}

		models.sort(comparePickerModels);
		const names: string[] = [];
		const labels: string[] = [];
		const items: ISettingsItem[] = [];
		for (const { name, model } of models) {
			const status: string[] = [];
			if (next.name === name) {
				status.push("下一轮");
			}

			if (model.config === undefined) {
				status.push(model.selectable === true ? "需配置网关 API Key" : "不可用");
			}

			names.push(name);
			labels.push(model.label ?? name);
			items.push({ value: [model.provider ?? "自定义", ...status].join(" · "),
				detail: describeModel(model), keywords: `${name} ${model.modelName ?? model.config?.modelName ?? ""}` });
		}

		if (hasOverride) {
			labels.push("使用启动配置");
			items.push({ detail: "清除当前会话的显式模型和推理档位选择。" });
		}

		if (labels.length === 0) {
			labels.push("查看配置文件");
			items.push({ detail: next.error ?? "请在配置文件中添加提供商及模型后重新载入。" });
		}

		/**
		 * 先选择模型，再按支持的档位决定是否请求推理强度
		 * @param index 模型列表中被确认的原始索引
		 */
		async function pick(this: TerminalController, index: number): Promise<void> {
			const name: string | undefined = names[index];
			if (name === undefined) {
				if (hasOverride) {
					await this.#applyPickerModel(fromSettings, target, undefined);
				} else {
					this.#showConfiguration(undefined, this.#openModels.bind(this, fromSettings, target));
				}

				return;
			}

			const selection: IModelSelection = this.#requireModel(name);
			const efforts: readonly TReasoningEffort[] = selection.reasoningEfforts ?? [];
			if (efforts.length === 0) {
				await this.#chooseModelScope(fromSettings, target, name, undefined,
					this.#openModels.bind(this, fromSettings, target, index));
			} else {
				this.#pickEffort(fromSettings, target, name, selection, efforts, index);
			}
		}

		this.#publishSettings({
			title: target === "default" ? "设置 › 默认模型" : fromSettings ? "设置 › 会话模型" : "选择模型",
			text: target === "default" ? "保存到用户设置，用于没有更高优先级设置的会话。"
				: `下一轮 · ${modelLabel(next)}`,
			options: labels, menu: { items, selected: selected ?? (next.name === undefined ? 0 : names.indexOf(next.name)),
				filterable: names.length > 0, back: fromSettings },
			...(fromSettings ? { back: this.#showSettings.bind(this) } : {}), pick: pick.bind(this),
		});
	}

	/**
	 * 只为所选模型提供该模型声明支持的推理档位
	 * @param fromSettings 是否从设置首页进入模型列表
	 * @param target 将选择保存到当前会话或用户设置
	 * @param name 模型在配置中的唯一名称
	 * @param selection 已核验的模型配置及显示信息
	 * @param efforts 模型支持的推理强度
	 * @param previousIndex 返回模型列表时高亮的索引
	 */
	#pickEffort(
		fromSettings: boolean, target: TModelPickerTarget, name: string, selection: IModelSelection,
		efforts: readonly TReasoningEffort[], previousIndex: number,
	): void {
		const configured: TReasoningEffort | undefined = selection.reasoningEffort ?? selection.config?.reasoningEffort;
		const next: IModelSelection = this.#modelSelection();
		const current: TReasoningEffort | undefined = target === "session" && next.name === name
			? next.reasoningEffort ?? next.config?.reasoningEffort : configured;
		const selected: number = current === undefined || current === configured ? 0 : efforts.indexOf(current) + 1;
		/**
		 * 确认完成后成对保存模型与档位
		 * @param index 选择列表中的档位索引，首项为模型配置值
		 */
		function pick(this: TerminalController, index: number): Promise<void> {
			return this.#chooseModelScope(fromSettings, target, name, efforts[index - 1],
				this.#pickEffort.bind(this, fromSettings, target, name, selection, efforts, previousIndex));
		}

		this.#publishSettings({ title: `${selection.label ?? name} › 推理档位`,
			options: ["使用模型配置", ...efforts], menu: { selected, back: true, items: [{ value: configured ?? "网关默认" }] },
			back: this.#openModels.bind(this, fromSettings, target, previousIndex), pick: pick.bind(this) });
	}

	/**
	 * 确认模型应用范围，设置首页的默认模型入口直接保存用户配置
	 * @param fromSettings 是否从设置首页进入
	 * @param target 模型选择器的原始入口
	 * @param name 用户选择的模型
	 * @param effort 用户选择的推理档位
	 * @param back 返回修改模型或档位的动作
	 */
	async #chooseModelScope(
		fromSettings: boolean, target: TModelPickerTarget, name: string, effort: TReasoningEffort | undefined,
		back: () => void,
	): Promise<void> {
		if (target === "default") {
			await this.#applyPickerModel(fromSettings, target, name, effort);
			return;
		}

		const selected: IModelSelection = this.#requireModel(name, effort);
		/**
		 * 保存所选的应用范围
		 * @param index 仅此会话或同时保存为用户默认
		 */
		function pick(this: TerminalController, index: number): Promise<void> {
			return this.#applyPickerModel(fromSettings, index === 0 ? "session" : "both", name, effort);
		}

		this.#publishSettings({ title: "模型应用范围", text: modelLabel(selected),
			options: ["仅此会话", "此会话和用户默认"], menu: { back: true, items: [
				{ detail: "从下一轮起使用，恢复此会话时保留选择。" },
				{ detail: "从下一轮起使用，同时保存为新会话的用户默认模型。" },
			] }, back, pick: pick.bind(this) });
	}

	/**
	 * 校验模型及指定的档位可选，允许随后再配置 API Key
	 * @param name 用户设置中的模型名称
	 * @param effort 用户指定的推理档位
	 */
	#requireModel(name: string, effort?: TReasoningEffort): IModelSelection {
		const selected: IModelSelection | undefined = this.#profiles?.select(name, effort);
		if (selected?.config === undefined && selected?.selectable !== true) {
			throw new Error(selected?.error ?? "请在设置中添加模型配置。");
		}

		return selected;
	}

	/**
	 * 保存选择，活动轮次继续使用自己的快照
	 * @param fromSettings 是否在保存后返回设置首页
	 * @param target 保存到当前会话、用户设置或两者
	 * @param name 模型名称，省略时清除会话覆盖
	 * @param effort 用户选择的推理档位
	 */
	async #applyPickerModel(
		fromSettings: boolean, target: TModelPickerTarget | "both", name: string | undefined, effort?: TReasoningEffort,
	): Promise<void> {
		const choice: ILocalChoice | undefined = this.#choice;
		if (target !== "default" && this.#runtime.readOnly) {
			throw new Error("当前会话只能查看，无法保存会话设置。");
		}

		if (target !== "session" && name !== undefined) {
			await this.#profiles?.saveDefault(name, effort);
			this.#modelRevision++;
			if (choice !== this.#choice || this.#transition !== undefined || this.#isExiting()) {
				return;
			}

			if (target === "default") {
				this.#showSettings("已保存用户默认模型。");
				return;
			}
		}

		if (name !== undefined) {
			this.#requireModel(name, effort);
		}

		this.#setModelOverride(name, effort);
		if (target === "both") {
			this.#sessionNotice = `${this.#sessionNotice ?? ""}已保存为用户默认。`;
		}

		if (fromSettings) {
			this.#showSettings(this.#sessionNotice);
		} else {
			this.#choice = undefined;
			this.#notify();
		}
	}

	/**
	 * 为命令行形式的 /model 应用已核验的模型默认档位
	 * @param name 用户配置中的模型名称
	 */
	#selectModel(name: string): void {
		this.#requireModel(name);
		this.#setModelOverride(name);
	}

	/**
	 * 空白会话的选择延迟到首轮落盘，已开始的会话立即记录
	 * @param name 显式选择的名称，省略时恢复启动优先级
	 * @param effort 显式推理档位，省略时使用模型配置
	 */
	#setModelOverride(name: string | undefined, effort?: TReasoningEffort): void {
		if (this.#runtime.sessionId === undefined) {
			this.#profileOverride = name;
			this.#effortOverride = effort;
		} else {
			this.#runtime.updatePreferences({ profile: name ?? "", reasoningEffort: effort ?? "" });
		}

		this.#modelRevision++;
		this.#sessionNotice = name === undefined ? "下一轮将按启动配置选择模型。"
			: `下一轮模型已切换为 ${modelLabel(this.#modelSelection())}。`;
		this.#notify();
	}

	/**
	 * 显示设置首页，用具体的操作入口与状态代替配置长文
	 * @param notice 最近完成的设置操作反馈
	 */
	#showSettings(notice?: string): void {
		const next: IModelSelection = this.#modelSelection();
		const active: IModelSelection | undefined = this.#activeModel;
		const options: string[] = ["会话模型"];
		const items: ISettingsItem[] = [{ value: modelLabel(next), detail: describeModel(next) }];
		const actions: (() => void | Promise<void>)[] = [this.#openModels.bind(this, true)];
		if (this.#profiles !== undefined) {
			options.push("默认模型", "提供商与模型", "网页搜索", "配置文件");
			items.push(
				{ value: "用户设置", detail: "选择新会话使用的用户默认模型及推理档位。" },
				{ detail: "设置网关和共享 API Key，管理模型和 token 限制。" },
				{ value: modelSearchStatus(next), detail: "查看模型能力并启用或停用提供商的原生网页搜索。" },
				{ value: "settings.json", detail: this.#profiles.userPath },
			);
			actions.push(this.#openModels.bind(this, true, "default"), this.#showCatalog.bind(this),
				this.#showSearchSettings.bind(this),
				this.#showConfiguration.bind(this));
		}

		if (this.#windowSettings !== undefined) {
			options.push("独立窗口");
			items.push({ value: "下次打开时生效", detail: "调整 Windows 独立终端窗口的列数与行数。" });
			actions.push(this.#openWindowSettings.bind(this));
		}

		/**
		 * 根据高亮的设置项打开对应页面
		 * @param index 用户确认的设置入口
		 */
		function pick(index: number): void | Promise<void> {
			return actions[index]?.();
		}

		this.#publishSettings({
			title: "设置", options, pick, menu: { items, notice },
			text: active === undefined ? modelSources[next.source]
				: `当前轮次 · ${modelLabel(active)}\n下一轮 · ${modelLabel(next)}`,
		});
	}

	/** 打开可编辑目录，晚到的写入结果不能覆盖后来打开的页面 */
	#showCatalog(): void {
		const profiles: ModelProfiles | undefined = this.#profiles;
		if (profiles === undefined) {
			return;
		}

		const parent: ILocalChoice | undefined = this.#choice;
		let current: ICatalogPage | undefined;
		/** 核验目录页面仍属于当前设置交互 */
		function canNavigate(this: TerminalController): boolean {
			return this.#profiles === profiles && this.#transition === undefined && !this.#isExiting() &&
				(current === undefined ? this.#choice === parent : this.#choice?.pick === current.pick);
		}

		/**
		 * 只用目录中的公开页面数据刷新界面
		 * @param page 新页及用户操作
		 */
		function show(this: TerminalController, page: ICatalogPage): void {
			if (canNavigate.call(this)) {
				current = page;
				this.#publishSettings(page);
			}
		}

		/** 使异步准备中的旧模型输入不能发送到刚更新的网关 */
		function changed(this: TerminalController): void {
			this.#modelRevision++;
		}

		/** 从目录首页返回设置 */
		function back(this: TerminalController): void {
			if (canNavigate.call(this)) {
				this.#showSettings();
			}
		}

		new CatalogSettings(profiles, show.bind(this), changed.bind(this), back.bind(this)).open();
	}

	/**
	 * 展示搜索是否可用及其用户级开关
	 * @param notice 更新用户设置后的反馈
	 */
	#showSearchSettings(notice?: string): void {
		const profiles: ModelProfiles | undefined = this.#profiles;
		const next: IModelSelection = this.#modelSelection();
		const enabled: boolean = profiles?.webSearchEnabled === true;
		/** 保存搜索开关，下一轮按当前提供商重新计算可用性 */
		async function toggle(this: TerminalController): Promise<void> {
			const choice: ILocalChoice | undefined = this.#choice;
			await profiles?.setWebSearch(!enabled);
			this.#modelRevision++;
			if (choice === this.#choice) {
				this.#showSearchSettings("已保存，下一轮生效。");
			}
		}

		this.#publishSettings({ title: "设置 › 网页搜索", text: `${modelLabel(next)} · ${modelSearchStatus(next)}`,
			options: [enabled ? "关闭网页搜索" : "启用网页搜索"], menu: { back: true, notice,
				items: [{ value: enabled ? "用户设置已开启" : "用户设置已关闭",
					detail: "已开启时，仅支持原生搜索的模型可以联网，本设置从下一轮生效。" }] },
			pick: toggle.bind(this), back: this.#showSettings.bind(this) });
	}

	/**
	 * 明确配置路径，以及从示例初始化或在编辑后重新载入的入口
	 * @param notice 初始化或重新载入的反馈
	 * @param back 返回配置文件页面的上一级
	 */
	#showConfiguration(notice?: string, back: () => void = this.#showSettings.bind(this)): void {
		const profiles: ModelProfiles | undefined = this.#profiles;
		const next: IModelSelection = this.#modelSelection();
		/**
		 * 初始化或重新读入文件后刷新已准备的下一轮模型
		 * @param index 被选择的配置操作
		 */
		async function pick(this: TerminalController, index: number): Promise<void> {
			const choice: ILocalChoice | undefined = this.#choice;
			if (index === 0 && profiles !== undefined) {
				const opened: string = await openUserSettingsInEditor(profiles.userPath, this.#workspaceRoot);
				if (choice === this.#choice) {
					this.#showConfiguration(opened, back);
				}

				return;
			}

			try {
				if (index === 1) {
					await profiles?.reload();
				} else {
					await profiles?.createExample();
				}
			} finally {
				this.#modelRevision++;
			}

			if (choice === this.#choice) {
				this.#showConfiguration(index === 1 ? "已重新载入设置。" : "已生成示例，请编辑用户设置并重新载入。", back);
			}
		}

		const paths: string = profiles === undefined ? "当前入口使用固定的启动配置。"
			: `用户设置  ${profiles.userPath}\n项目设置  ${profiles.projectPath}`;
		this.#publishSettings({ title: "设置 › 配置文件", text: next.error ?? "编辑文件后，重新载入方可更新当前会话。",
			options: profiles === undefined ? [] : ["打开用户配置", "重新载入设置", "生成示例配置"],
			menu: { back: true, notice, items: [{ detail: paths }, { detail: paths }, { detail: profiles?.userPath }] },
			pick: pick.bind(this), back });
	}

	/** 读取下次启动的独立窗口尺寸，不阻塞设置首页 */
	async #openWindowSettings(): Promise<void> {
		const settings: TerminalWindowSettings | undefined = this.#windowSettings;
		if (settings === undefined) {
			return;
		}

		const choice: ILocalChoice | undefined = this.#choice;
		let size: ITerminalWindowSize = DEFAULT_TERMINAL_WINDOW_SIZE;
		let notice: string | undefined;
		try {
			size = await settings.read();
		} catch {
			// 与 Windows 启动器保持一致，读取失败时按默认尺寸显示
			notice = "无法读取独立窗口尺寸，开窗时使用默认值。";
		}

		if (choice === this.#choice) {
			this.#showWindowSettings(settings, size, notice);
		}
	}

	/**
	 * 显示下次独立开窗的尺寸，提供修改及恢复操作
	 * @param settings 当前用户的独立窗口设置
	 * @param size 下次开窗采用的列数与行数
	 * @param notice 当前操作的反馈
	 */
	#showWindowSettings(settings: TerminalWindowSettings, size: ITerminalWindowSize, notice?: string): void {
		const value: string = `${String(size.columns)} 列 × ${String(size.rows)} 行`;
		const defaults: ITerminalWindowSize = DEFAULT_TERMINAL_WINDOW_SIZE;
		/**
		 * 打开专用编辑器或立即恢复默认值
		 * @param index 用户确认的尺寸操作
		 */
		async function pick(this: TerminalController, index: number): Promise<void> {
			if (index === 0) {
				this.#editWindowSize(settings, size);
				return;
			}

			const choice: ILocalChoice | undefined = this.#choice;
			await settings.reset();
			if (choice === this.#choice) {
				this.#showWindowSettings(settings, defaults, "已恢复默认尺寸，下次打开独立窗口时生效。");
			}
		}

		this.#publishSettings({ title: "设置 › 独立窗口", text: `下次打开独立窗口 · ${value}`,
			options: ["修改独立窗口尺寸", "恢复默认尺寸"],
			menu: { back: true, notice,
				items: [undefined, { value: `${String(defaults.columns)} × ${String(defaults.rows)}` }] },
			pick: pick.bind(this), back: this.#showSettings.bind(this) });
	}

	/**
	 * 就地编辑尺寸，输入有误可保留原文并继续修改
	 * @param settings 当前用户的独立窗口设置
	 * @param size 编辑前的有效尺寸
	 */
	#editWindowSize(settings: TerminalWindowSettings, size: ITerminalWindowSize): void {
		/**
		 * 校验并保存列数与行数
		 * @param index 专用编辑器固定使用首个操作索引
		 * @param answer 输入的列数和行数
		 */
		async function save(this: TerminalController, index: number, answer?: string): Promise<void> {
			if (index !== 0) {
				return;
			}

			const parsed: ITerminalWindowSize | undefined = parseTerminalWindowSize(answer ?? "");
			if (parsed === undefined) {
				throw new Error(`请输入列数 × 行数，两项均为 1–${String(MAX_TERMINAL_WINDOW_DIMENSION)} 的整数。`);
			}

			const choice: ILocalChoice | undefined = this.#choice;
			await settings.save(parsed);
			if (choice === this.#choice) {
				this.#showWindowSettings(settings, parsed, "已保存尺寸，下次打开独立窗口时生效。");
			}
		}

		this.#publishSettings({ title: "设置 › 独立窗口 › 修改尺寸", text: "输入列数 × 行数，例如 100x30。",
			options: ["保存尺寸"], freeTextIndex: 0, freeTextPlaceholder: "例如 100x30",
			menu: { back: true, editValue: `${String(size.columns)}x${String(size.rows)}` },
			pick: save.bind(this), back: this.#showWindowSettings.bind(this, settings, size) });
	}

	/** 从会话存储汇总最近执行根并打开选择器 */
	async #openProjects(): Promise<void> {
		const runtime: SessionRuntime = this.#runtime;
		const projects: readonly IRecentProject[] = await this.#store?.recentProjects() ?? [];
		if (runtime !== this.#runtime || this.#transition !== undefined || this.#isExiting()) {
			return;
		}

		if (projects.length === 0) {
			this.#showInformation("最近项目", "发送第一条消息或进入 Plan 后，项目会出现在这里。");
			return;
		}

		/**
		 * 在开始切换前确认项目仍对应当前面板中的选择
		 * @param index 用户明确选择的项目位置
		 */
		async function pick(this: TerminalController, index: number): Promise<void> {
			const project: IRecentProject | undefined = projects[index];
			if (project !== undefined) {
				await this.#switchProject(project);
			}
		}

		/**
		 * 显示项目的真实执行根以区分同名 checkout
		 * @param project 来自会话日志的项目记录
		 */
		function projectPath(project: IRecentProject): string {
			return project.executionRoot;
		}

		this.#choice = {
			id: `local-${String(this.#nextChoice++)}`, title: "最近项目",
			options: projects.map(projectPath), pick: pick.bind(this),
		};
		this.#notify();
	}

	/**
	 * 串行释放旧会话的权限及作业，再为目标执行根打开选择器
	 * @param project 最近会话中记录的真实工作区身份
	 */
	async #switchProject(project: IRecentProject): Promise<void> {
		if (project.executionRoot === this.#workspaceRoot) {
			await this.#openPicker();
			return;
		}

		this.#modelRevision++;
		const change: Promise<void> = this.#openProject(project);
		this.#transition = change;
		this.#terminalWrites.abort();
		this.#notify();
		try {
			await change;
		} finally {
			this.#transition = undefined;
			if (!this.#isExiting()) {
				this.#terminalWrites = new AbortController();
			}

			this.#notify();
		}
	}

	/**
	 * 校验目标目录及列表后切换默认配置、审批边界和会话运行时
	 * @param project 最近项目列表中已选择的一项
	 */
	async #openProject(project: IRecentProject): Promise<void> {
		const workspace: ISessionWorkspace = await readSessionWorkspace(project.executionRoot);
		if (workspace.executionRoot !== project.executionRoot || workspace.gitRoot !== project.gitRoot) {
			throw new Error("项目目录身份已变化，请从确认后的路径重新启动。");
		}

		const profiles: ModelProfiles | undefined = await this.#loadProfiles?.(workspace.executionRoot);
		const sessions: readonly ISessionSummary[] | undefined = await this.#store?.list(workspace);
		await this.#runtime.close();
		if (this.#isExiting()) {
			return;
		}

		this.#workspaceRoot = workspace.executionRoot;
		this.#workspaceLookup = undefined;
		this.#profiles = profiles ?? this.#profiles;
		this.#inputHistory = readInputHistory(this.#workspaceRoot);
		this.#approvals = new ApprovalBroker(this.#workspaceRoot, this.#approvalChanged.bind(this));
		await this.#replaceRuntime("workspace");
		this.#sessionPicker = sessions;
	}

	/**
	 * 按独占会话日志保存标题或归档状态
	 * @param action 命名或归档操作
	 * @param argument 用户提供的标题
	 */
	async #sessionPreferences(action: "rename" | "archive", argument: string): Promise<void> {
		if (this.#runtime.sessionId === undefined || this.#runtime.busy || this.#runtime.readOnly) {
			throw new Error("请在已保存且空闲的可写会话中操作。");
		}

		if (action === "rename") {
			if (argument === "" || /[\r\n]/u.test(argument) || argument.includes("\0") || argument.length > 160) {
				throw new Error("请输入 1–160 个字符的单行标题。");
			}

			this.#runtime.updatePreferences({ title: argument });
			this.#sessionNotice = `会话已命名为 ${argument}。`;
			this.#notify();
		} else {
			this.#runtime.updatePreferences({ archived: true });
			await this.#switchSession("new", "workspace");
			this.#sessionNotice = "会话已归档。可在 /resume 中切换到归档列表。";
			this.#notify();
		}
	}

	/**
	 * 运行与独立命令共用的诊断，本地检查是默认操作
	 * @param argument 显式网关检查选项
	 */
	async #diagnose(argument: string): Promise<void> {
		if (argument !== "" && argument !== "--check-gateway") {
			throw new Error("用法：/doctor [--check-gateway]。");
		}

		const runtime: SessionRuntime = this.#runtime;
		const selection: IModelSelection = this.#modelSelection();
		const result: Awaited<ReturnType<typeof runDoctor>> = await runDoctor({
			workspaceRoot: this.#workspaceRoot,
			stateDirectory: this.#store?.directory ?? "",
			...(selection.config === undefined ? {} : { config: selection.config }),
			...(selection.error === undefined ? {} : { configError: selection.error }),
			checkGateway: argument !== "",
		});
		if (runtime === this.#runtime && !this.#isExiting()) {
			this.#showInformation("诊断", formatDoctorResult(result));
		}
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
		/** 在轮次开始时读取这个运行时已确定的模型配置 */
		const resolveConfig: () => IOpenAIConfig | undefined = (): IOpenAIConfig | undefined =>
			this.#modelSelection().config;
		return new SessionRuntime({
			resolveConfig, workspaceRoot: this.#workspaceRoot, initialScope: scope, approveHost,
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

		// 首轮仅为当前空白会话取得持久身份，其他切换使待发输入失效
		if (destination !== "first-turn") {
			this.#modelRevision++;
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
		if (id === undefined && this.#profileOverride !== undefined) {
			try {
				journal.append({ type: "session.preferences", preferences: { profile: this.#profileOverride,
					...(this.#effortOverride === undefined ? {} : { reasoningEffort: this.#effortOverride }) } });
			} catch (error) {
				await journal.close();
				throw error;
			}
		}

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
			this.#profileOverride = undefined;
			this.#effortOverride = undefined;
			this.#activeModel = undefined;
			this.#usageModel = undefined;
			this.#failedDraft = undefined;
			this.#unsubscribe = replacement.subscribe(this.#receive.bind(this));
			installed = true;
			this.#sessionPicker = undefined;
			this.#sessionNotice = undefined;
			this.#permissionStatus = undefined;
			this.#lastRevocation = undefined;
			this.#lastApproval = undefined;
			this.#dismissedPlan = undefined;
			this.#choice = undefined;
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
				// 仅在接纳后保存普通对话历史，Plan 及被拒收的输入不写入工作区
				if (this.#submittedDraft !== undefined && !this.#runtime.plan.active) {
					appendInputHistory(event.prompt, this.#workspaceRoot);
					this.#inputHistory = deduplicateInputHistory([...this.#inputHistory, event.prompt]);
				}

				this.#activeModel = this.#modelSelection();
				this.#failedDraft = undefined;
				this.#appendText("user", event.prompt);
				this.#active = {
					id: event.id, tools: new Map(), confirmed: new Set(), text: "", draft: this.#submittedDraft,
				};
				this.#submittedDraft = undefined;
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
				this.#usageModel = this.#activeModel;
				this.#activeModel = undefined;
				this.#active = undefined;
				if (event.contextExceeded === true && active?.draft !== undefined) {
					this.#failedDraft = { turnId: event.id, text: active.draft };
				}

				if (active !== undefined) {
					const tools: IToolMessage[] = [];
					for (const tool of active.tools.values()) {
						tools.push(tool.status === "执行中" ? { ...tool, status: "待核实" } : tool);
					}

					this.#messages = [...this.#messages, ...tools];
					if (event.status !== "completed" && active.text.trim() !== "") {
						this.#appendText("assistant", `[部分内容，本轮未完成]\n${active.text}`);
					}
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
