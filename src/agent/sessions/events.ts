import { modelMessageSchema } from "ai";
import { z } from "zod";

import type { IOpenAIConfig, ITokenUsageInfo, TReasoningEffort } from "../../types.js";
import type { IHistoryCommit, IHistoryItem } from "../context/sessionHistory.js";
import type { IExecutionFailure, IExecutionReport } from "../execution/types.js";
import type { ICallReference, ICallSummary, IRequestAttempt } from "../modelRequests.js";
import type { ITurnBudgetSnapshot } from "../turnBudget.js";
import { type IPlanProposal, type IPlanState, planDetailsSchema, planQuestionSchema } from "./plan.js";
import {
	approvedProgress, type ITaskProgress, progressUpdateSchema, recordProgress, type TProgressChange,
} from "./progress.js";
import { callKey, previewSchemas, type TToolReceipt } from "./timeline.js";
import type { ISessionWorkspace } from "./workspace.js";

export interface IVerificationSource {
	/** 原操作所在的轮次 */
	readonly turnId: string;
	/** 用户明确选择重跑的操作 */
	readonly operationId: string;
}

export interface ISessionFileReference {
	/** 相对于 Git 根或普通执行根的来源路径 */
	readonly path: string;
	/** 用户选择的首行，从 1 开始 */
	readonly startLine: number;
	/** 用户选择的末行，包含该行 */
	readonly endLine: number;
	/** 发给模型的最后一行，包含可能部分截断的行 */
	readonly resolvedThroughLine: number;
	/** 来源内容是否因读取上限被截断 */
	readonly truncated: boolean;
}

export interface ISessionPreferences {
	/** 上次显式选择的 profile 名，空字符串表示重新使用启动优先级 */
	readonly profile?: string | undefined;
	/** 与会话模型一起选择的推理档位，空字符串表示使用模型配置 */
	readonly reasoningEffort?: TReasoningEffort | "" | undefined;
	/** 用户为当前会话设置的标题 */
	readonly title?: string | undefined;
	/** 会话是否从默认列表隐藏 */
	readonly archived?: boolean | undefined;
}

export type TSessionEventData = {
	/** 首条事件，用于确认日志归属 */
	readonly type: "session.created";
	/** 创建时的执行根及 Git 状态 */
	readonly workspace: ISessionWorkspace;
} | {
	/** 用户主动修改的会话级偏好 */
	readonly type: "session.preferences";
	/** 只包含这次变化的字段 */
	readonly preferences: ISessionPreferences;
} | {
	/** 用户进入、修订、回答或退出规划时的状态变更 */
	readonly type: "plan.changed";
	/** 变更后可完整恢复的规划状态 */
	readonly plan: IPlanState;
} | {
	/** 在第一个模型请求之前写入用户的原始输入 */
	readonly type: "turn.started";
	/** 用户主动提交的输入标识，保留用于重复回执 */
	readonly inputId?: string | undefined;
	/** 仅记录本轮实际模型与协议设置，排除网关地址和凭据 */
	readonly model?: Pick<IOpenAIConfig, "modelName" | "apiType" | "provider" | "deepseekChat" |
		"reasoningEffort" | "contextWindow" | "maxOutputTokens" | "webSearch"> | undefined;
	/** 本轮的稳定编号 */
	readonly turnId: string;
	/** 用户提交的原始文本 */
	readonly prompt: string;
	/** 直接重跑关联的原始操作，普通模型轮次省略 */
	readonly rerunOf?: IVerificationSource | undefined;
	/** 已核对并实际附加到此请求的文件来源 */
	readonly references?: readonly ISessionFileReference[] | undefined;
	/** 用户明确选择实施的当前版本，和实施轮原子写入 */
	readonly approvedPlan?: IPlanProposal | undefined;
} | {
	/** 已接纳的实施报告或现场变化，在轮次终态之前持久化 */
	readonly type: "progress.updated";
	/** 当前实施轮次 */
	readonly turnId: string;
	/** 只作用于受批准版本约束的当前任务 */
	readonly change: TProgressChange;
} | {
	/** 在执行前确定该调用及其前面已稳定正文的顺序 */
	readonly type: "tool.started";
	/** 归属的对话轮次 */
	readonly turnId: string;
	/** 所属模型步骤与批内序号 */
	readonly call: ICallReference;
	/** 工具目录内名称 */
	readonly tool: string;
	/** 安全截取的参数预览 */
	readonly input: string;
	/** 路径、命令或查询摘要 */
	readonly target: string;
	/** 本次调用前的稳定正文，批内只写一次 */
	readonly lead?: string | undefined;
} | {
	/** 只有没有实际执行收据的调用才单独记录展示结果 */
	readonly type: "tool.finished";
	/** 对话轮次 */
	readonly turnId: string;
	/** 早先登记的工具位置 */
	readonly call: ICallReference;
	/** 有界结果与可确认状态 */
	readonly receipt: TToolReceipt;
} | {
	/** 在允许有副作用的工具执行前写入的意图 */
	readonly type: "operation.started";
	/** 实际执行所对应的模型请求与调用，人工重跑时省略 */
	readonly call?: ICallReference | undefined;
	/** 调用工具的轮次编号 */
	readonly turnId: string;
	/** 本次操作的稳定编号 */
	readonly operationId: string;
	/** 注册给模型的工具名 */
	readonly tool: string;
	/** 工具确认的有效目标和意图，使用 JSON 值表示 */
	readonly target: unknown;
} | {
	/** 工具已确认的结果，允许晚于轮次终态到达 */
	readonly type: "operation.finished";
	/** 最初发起操作的轮次编号 */
	readonly turnId: string;
	/** 对应意图事件的操作编号 */
	readonly operationId: string;
	/** 工具返回的 JSON 值 */
	readonly result: unknown;
} | {
	/** 已交回的后台作业完成结算 */
	readonly type: "job.finished";
	/** 最初发起作业的轮次编号 */
	readonly turnId: string;
	/** 启动作业的操作编号 */
	readonly operationId: string;
	/** 进程最终状态、实际退出码和有界日志 */
	readonly result: IExecutionReport;
} | {
	/** 与成功轮次的可回放消息一并提交的终态 */
	readonly type: "turn.finished";
	/** 失败或取消时最后一段未提交的正文，仅供显示 */
	readonly partial?: string | undefined;
	/** 已经随成功采样交付的后台操作编号 */
	readonly reportedJobs?: readonly string[] | undefined;
	/** 本轮发送记录，包含重试及独立搜索，无原始请求内容 */
	readonly attempts?: readonly IRequestAttempt[] | undefined;
	/** 已结束的轮次编号 */
	readonly turnId: string;
	/** 用户可见的实际轮次结局 */
	readonly status: "completed" | "failed" | "cancelled";
	/** 面向用户的答复或终止说明 */
	readonly text: string;
	/** 成功轮次原始消息组及其摘要边界 */
	readonly history?: IHistoryCommit | undefined;
	/** 模型网关报告的本轮 token 用量 */
	readonly usage?: ITokenUsageInfo | undefined;
	/** 交互轮次的请求与活动时间统计 */
	readonly budget?: ITurnBudgetSnapshot | undefined;
	/** 重跑未到达后端记录边界时的实际失败 */
	readonly rerunFailure?: IExecutionFailure | undefined;
	/** 规划轮的提案或待答卡，与模型历史原子写入 */
	readonly plan?: IPlanState | undefined;
};

export interface ISessionEvent {
	/** JSONL 事件格式版本 */
	readonly version: 1 | 2 | 3 | 4 | 5;
	/** 事件所属的稳定会话编号 */
	readonly sessionId: string;
	/** 从 1 开始连续递增的单会话序号 */
	readonly seq: number;
	/** UTC ISO 8601 事件时间 */
	readonly at: string;
	/** 按事件种类解析的业务数据 */
	readonly data: TSessionEventData;
}

export interface IFutureSessionIdentity {
	/** 与状态目录中的会话 ID 一致时才可查看 */
	readonly sessionId: string;
	/** 会话身份事件携带的原始活动时间 */
	readonly at: string;
	/** 仅用于核对归属的可识别工作区字段 */
	readonly workspace: ISessionWorkspace;
}

type TFutureSessionEnvelope = Pick<IFutureSessionIdentity, "sessionId" | "at"> & {
	/** 包含可辨识的工作区身份 */
	readonly data: {
		/** 创建时的工作区真实路径 */
		readonly workspace: ISessionWorkspace;
	};
};

type TCompletion = "operation.finished" | "job.finished";

interface IToolPosition extends ICallReference {
	/** 同一调用不能以另一个工具名越过执行边界 */
	readonly tool: string;
}

interface ITurnOrder {
	/** 已派发且尚未汇报的进度调用，单次调用只允许生效一次 */
	readonly progressCalls: Set<string>;
	/** 已分配位置的工具调用，用于校验结果配对 */
	readonly tools: Map<string, IToolPosition>;
	/** 已获得结果或真实执行意图的调用 */
	readonly resolved: Set<string>;
	/** 已开始的实际操作在本轮模型调用中的位置 */
	readonly calls: ICallReference[];
	/** 当前轮次是否已经提交终态 */
	finished: boolean;
	/** 各操作已经写入的结果和结算类型 */
	readonly operations: Map<string, Set<TCompletion>>;
	/** 此轮只执行用户确认的本地操作 */
	readonly verification: boolean;
}

/**
 * 在提交终态前验证本轮请求次序及操作来源，异常中断的日志仍能保留已写意图
 * @param turn 此轮已有的可信操作
 * @param data 本轮拟写入的模型尝试及终态
 */
function checkAttempts(turn: ITurnOrder, data: Extract<TSessionEventData, { type: "turn.finished" }>): void {
	const attempts: readonly IRequestAttempt[] | undefined = data.attempts;
	if (attempts === undefined && turn.calls.length === 0) {
		return;
	}

	if (attempts === undefined || turn.verification) {
		throw new Error("会话日志中模型尝试与操作来源不符。");
	}

	let requests: number = 0;
	let previous: IRequestAttempt | undefined;
	for (const [index, attempt] of attempts.entries()) {
		const step: number = previous?.stepId ?? 0;
		const retry: boolean = attempt.stepId === step && attempt.kind === previous?.kind &&
			attempts[index - 2]?.stepId !== step && previous.calls === undefined && previous.finishReason === undefined;
		if (attempt.attemptId !== index + 1 || (!retry && attempt.stepId !== step + 1) ||
			(attempt.calls !== undefined && attempt.kind !== "model")) {
			throw new Error("会话日志中请求尝试的顺序或类型无效。");
		}

		const ids: Set<string> = new Set();
		for (const call of attempt.calls ?? []) {
			if (ids.has(call.toolCallId)) {
				throw new Error("会话日志中同批工具调用编号重复。");
			}

			ids.add(call.toolCallId);
		}

		if (attempt.kind !== "search-http") {
			requests++;
		}

		previous = attempt;
	}

	if (data.budget !== undefined && data.budget.requests !== requests) {
		throw new Error("会话日志中的模型请求数与实际尝试不符。");
	}

	for (const call of turn.calls) {
		const attempt: IRequestAttempt | undefined = attempts[call.attemptId - 1];
		const tool: IToolPosition | undefined = turn.tools.get(callKey(data.turnId, call));
		const summary: ICallSummary | undefined = attempt?.calls?.[call.index];
		if (attempt?.stepId !== call.stepId || summary?.toolCallId !== call.toolCallId ||
			(tool !== undefined && summary.toolName !== tool.tool)) {
			throw new Error("会话日志的操作无法匹配原模型调用。");
		}
	}
}

/**
 * 在工具派发与交回时分别登记位置，进度报告只能落在两者之间
 * @param turn 已经开始的当前轮次
 * @param data 本次工具的开始或交回事件
 */
function recordTool(
	turn: ITurnOrder, data: Extract<TSessionEventData, { type: "tool.started" | "tool.finished" }>,
): void {
	const key: string = callKey(data.turnId, data.call);
	const prior: ICallReference | undefined = turn.tools.get(key);
	if (turn.finished || turn.verification || turn.resolved.has(key)) {
		throw new Error("会话日志工具条目已结束或不属于实施轮次。");
	}

	if (data.type === "tool.started") {
		if (prior !== undefined || (data.call.index !== 0 && data.lead !== undefined)) {
			throw new Error("会话日志包含重复调用或批次正文。");
		}

		if (data.tool === "updateProgress") {
			turn.progressCalls.add(key);
		}

		turn.tools.set(key, { ...data.call, tool: data.tool });
		turn.calls.push(data.call);
	} else {
		if (prior?.toolCallId !== data.call.toolCallId || prior.attemptId !== data.call.attemptId) {
			throw new Error("会话日志工具结果缺少对应调用。");
		}

		turn.progressCalls.delete(key);
		turn.resolved.add(key);
	}
}

/** 检查同一会话有效前缀中的轮次和操作引用 */
export class SessionEventOrder {
	#progress: ITaskProgress | undefined;
	#approvedVersion: number = 0;
	#currentTurn: string | undefined;
	readonly #turns: Map<string, ITurnOrder> = new Map();
	readonly #inputs: Set<string> = new Set();

	/**
	 * 只接受当前实施轮的复核事件和一次性有效工具报告
	 * @param turn 已开始的轮次
	 * @param data 已通过格式检查的报告或现场核对结果
	 */
	#recordProgress(turn: ITurnOrder, data: Extract<TSessionEventData, { type: "progress.updated" }>): void {
		if (turn.finished || turn.verification || data.turnId !== this.#currentTurn) {
			throw new Error("进度更新必须来自当前实施轮。");
		}

		if (data.change.kind === "report") {
			const { call }: typeof data.change = data.change;
			const key: string = callKey(data.turnId, call);
			const prior: ICallReference | undefined = turn.tools.get(key);
			if (prior?.toolCallId !== call.toolCallId || prior.attemptId !== call.attemptId ||
				!turn.progressCalls.delete(key)) {
				throw new Error("进度更新缺少匹配的 updateProgress 调用。");
			}
		}

		this.#progress = recordProgress(this.#progress, data.change);
	}

	/**
	 * 验证新事件是否可追加，并登记它的轮次或操作状态
	 * @param data 已验证结构的业务事件
	 */
	public record(data: TSessionEventData): void {
		if (data.type === "plan.changed" || (data.type === "turn.finished" && data.plan !== undefined)) {
			// 进入新的规划即停止沿用原批准版本，退出也不恢复
			this.#progress = undefined;
		}

		if (data.type === "session.created" || data.type === "session.preferences" || data.type === "plan.changed") {
			return;
		}

		const turn: ITurnOrder | undefined = this.#turns.get(data.turnId);
		if (data.type === "turn.started") {
			if (turn !== undefined) {
				throw new Error("会话日志的轮次编号重复。");
			}

			if (data.approvedPlan !== undefined && data.approvedPlan.version <= this.#approvedVersion) {
				throw new Error("会话日志重复使用了早先批准的版本。");
			}

			const source: IVerificationSource | undefined = data.rerunOf;
			if (source !== undefined && (data.references !== undefined || data.approvedPlan !== undefined ||
				this.#turns.get(source.turnId)?.operations.has(source.operationId) !== true)) {
				throw new Error("重新验证缺少原操作或包含模型输入引用。");
			}

			if (data.inputId !== undefined) {
				if (this.#inputs.has(data.inputId) || source !== undefined) {
					throw new Error("会话日志中输入编号重复或与重跑操作冲突。");
				}

				this.#inputs.add(data.inputId);
			}

			this.#currentTurn = data.turnId;
			if (data.approvedPlan !== undefined) {
				this.#approvedVersion = data.approvedPlan.version;
				this.#progress = approvedProgress(data.approvedPlan);
			}

			this.#turns.set(data.turnId, {
				finished: false, operations: new Map(), verification: source !== undefined, calls: [],
				tools: new Map(), resolved: new Set(), progressCalls: new Set(),
			});
			return;
		}

		if (turn === undefined) {
			throw new Error("会话日志引用了尚未开始的轮次。");
		}

		if (data.type === "progress.updated") {
			this.#recordProgress(turn, data);
			return;
		}

		if (data.type === "tool.started" || data.type === "tool.finished") {
			recordTool(turn, data);
			return;
		}

		if (data.type === "turn.finished") {
			const mismatched: boolean = turn.verification
				? data.history !== undefined || data.budget !== undefined || data.plan !== undefined :
				data.rerunFailure !== undefined || (data.status === "completed" && (data.history?.entries.length ?? 0) === 0);
			if (turn.finished || mismatched || (data.status !== "completed" && data.history !== undefined)) {
				throw new Error("会话日志包含重复终态或不匹配的轮次结果。");
			}

			if (data.status === "completed" && (data.partial !== undefined || turn.tools.size !== turn.resolved.size)) {
				throw new Error("会话日志不能将未结束的工具或部分答复记录为成功。");
			}

			checkAttempts(turn, data);
			turn.finished = true;
			return;
		}

		const completions: Set<TCompletion> | undefined = turn.operations.get(data.operationId);
		if (data.type === "operation.started") {
			if (completions !== undefined || turn.finished) {
				throw new Error("会话日志中的操作重复或在轮次结束后启动。");
			}

			if (data.call !== undefined) {
				const key: string = callKey(data.turnId, data.call);
				const prior: IToolPosition | undefined = turn.tools.get(key);
				if (prior !== undefined) {
					if (prior.toolCallId !== data.call.toolCallId || prior.attemptId !== data.call.attemptId ||
						turn.resolved.has(key) || prior.tool !== data.tool) {
						throw new Error("会话日志操作与工具条目身份不符。");
					}

					turn.resolved.add(key);
				} else {
					// v4 缺少独立的工具条目，仍从真实操作校验调用来源
					turn.calls.push(data.call);
				}
			}

			turn.operations.set(data.operationId, new Set());
			return;
		}

		// 工具结果和作业结算可能以任一顺序出现，也可能晚于轮次终态
		if (completions === undefined || completions.has(data.type)) {
			throw new Error("会话日志的操作结果缺少意图或与已有结果重复。");
		}

		completions.add(data.type);
	}
}

const idSchema: z.ZodString = z.string().min(1);
const countSchema: z.ZodNumber = z.int().nonnegative();
const roleSchema: z.ZodType<IHistoryItem["role"]> = z.enum(["system", "user", "assistant", "tool"]);

/**
 * 恢复 JSON 序列化时省略的 token 统计字段
 * @param usage 网关上报并写入事件的用量字段
 */
function restoreUsage(usage: Partial<ITokenUsageInfo>): ITokenUsageInfo {
	return {
		inputTokens: usage.inputTokens, outputTokens: usage.outputTokens,
		totalTokens: usage.totalTokens, contextTokens: usage.contextTokens,
	};
}

const usageSchema: z.ZodType<ITokenUsageInfo> = z.strictObject({
	inputTokens: countSchema.optional(),
	outputTokens: countSchema.optional(),
	totalTokens: countSchema.optional(),
	contextTokens: countSchema.optional(),
}).transform(restoreUsage);

type TStoredHistoryItem = Omit<IHistoryItem, "toolName" | "toolCallId" | "status"> & {
	/** 历史正文为空时可省略的工具名 */
	toolName?: string | undefined;
	/** 关联调用和结果的可选 ID */
	toolCallId?: string | undefined;
	/** 工具结果的可选结局 */
	status?: IHistoryItem["status"];
};

/**
 * 还原不使用显式 undefined 的原始会话分段格式
 * @param item 验证后的 JSON 分段
 */
function restoreHistoryItem({ toolName, toolCallId, status, ...item }: TStoredHistoryItem): IHistoryItem {
	return {
		...item, ...(toolName === undefined ? {} : { toolName }), ...(toolCallId === undefined ? {} : { toolCallId }),
		...(status === undefined ? {} : { status }),
	};
}

const historySchema: z.ZodType<IHistoryCommit> = z.strictObject({
	serial: countSchema,
	turn: countSchema,
	entries: z.array(z.strictObject({
		id: idSchema,
		turn: countSchema,
		message: modelMessageSchema,
		items: z.array(z.strictObject({
			id: idSchema,
			turn: countSchema,
			role: roleSchema,
			text: z.string(),
			toolName: z.string().optional(),
			toolCallId: z.string().optional(),
			status: z.enum(["success", "error"]).optional(),
			truncated: z.boolean(),
		}).transform(restoreHistoryItem)),
	})),
	checkpoint: z.strictObject({ summary: z.string(), through: countSchema }),
});

const executionReportSchema: z.ZodType<IExecutionReport> = z.strictObject({
	sessionId: idSchema,
	description: z.string(),
	scope: z.enum(["workspace", "host"]),
	cwd: z.string(),
	shell: z.string().optional(),
	inputMode: z.enum(["none", "pipe", "pty"]),
	startedAt: countSchema,
	status: z.enum(["running", "stopping", "exited", "timed_out", "stopped", "denied", "unavailable", "spawn_failed"]),
	startCursor: countSchema,
	endCursor: countSchema,
	durationMs: z.number().nonnegative(),
	exitCode: z.int().optional(),
	message: z.string().optional(),
	output: z.strictObject({
		startCursor: countSchema,
		nextCursor: countSchema,
		endCursor: countSchema,
		expired: z.boolean(),
		truncated: z.boolean(),
		chunks: z.array(z.strictObject({ channel: z.enum(["stdout", "stderr", "terminal"]), text: z.string() })),
	}),
});

const operationIds = { turnId: idSchema, operationId: idSchema } satisfies Record<string, z.ZodString>;
const callSchema: z.ZodType<ICallReference> = z.strictObject({
	stepId: z.int().positive(), attemptId: z.int().positive(), index: countSchema, toolCallId: idSchema,
});
const attemptSchema: z.ZodType<IRequestAttempt> = z.strictObject({
	stepId: z.int().positive(), attemptId: z.int().positive(),
	kind: z.enum(["model", "summary", "search", "search-http"]),
	httpStatus: countSchema.optional(), waitMs: countSchema,
	finishReason: z.enum(["stop", "length", "content-filter", "tool-calls", "error", "other", "unknown"]).optional(),
	inputTokens: countSchema.optional(), outputTokens: countSchema.optional(), totalTokens: countSchema.optional(),
	calls: z.array(z.strictObject({
		toolCallId: idSchema, toolName: idSchema, outcome: z.enum(["returned", "error"]).optional(),
	})).optional(),
});
const fileReferenceSchema: z.ZodType<ISessionFileReference> = z.strictObject({
	path: idSchema, startLine: z.int().positive(), endLine: z.int().positive(),
	resolvedThroughLine: z.int().positive(), truncated: z.boolean(),
});
const budgetSchema: z.ZodType<ITurnBudgetSnapshot> = z.strictObject({
	requests: countSchema, activeMs: z.number().nonnegative(), approvalWaitMs: z.number().nonnegative(),
	reason: z.enum(["request_limit", "activity_limit"]).optional(),
});
const failureSchema: z.ZodType<IExecutionFailure> = z.strictObject({
	status: z.enum(["denied", "unavailable", "spawn_failed", "cancelled", "not_found", "invalid_input"]),
	message: z.string(), scope: z.enum(["workspace", "host"]).optional(),
	cwd: z.string().optional(), shell: z.string().optional(),
});
const workspaceSchema: z.ZodType<ISessionWorkspace> = z.strictObject({
	executionRoot: idSchema, gitRoot: idSchema.optional(), branch: idSchema.optional(), head: idSchema.optional(),
});
const preferencesSchema: z.ZodType<ISessionPreferences> = z.strictObject({
	profile: z.string().optional(), title: z.string().trim().min(1).optional(),
	reasoningEffort: z.enum(["", "none", "minimal", "low", "medium", "high", "xhigh", "max"]).optional(),
	archived: z.boolean().optional(),
});
const planProposalSchema: z.ZodType<IPlanProposal> = planDetailsSchema.extend({
	version: z.int().positive(), workspace: workspaceSchema,
});
const planStateSchema: z.ZodType<IPlanState> = z.strictObject({
	active: z.boolean(), revision: countSchema, proposal: planProposalSchema.optional(),
	question: planQuestionSchema.extend({ id: idSchema }).optional(),
	answer: z.strictObject({ questionId: idSchema, text: z.string().trim().min(1).max(4_096) }).optional(),
});

const sessionDataSchema: z.ZodType<TSessionEventData> = z.discriminatedUnion("type", [
	z.strictObject({ type: z.literal("session.created"), workspace: workspaceSchema }),
	z.strictObject({ type: z.literal("session.preferences"), preferences: preferencesSchema }),
	z.strictObject({ type: z.literal("plan.changed"), plan: planStateSchema }),
	z.strictObject({
		type: z.literal("progress.updated"), turnId: idSchema,
		change: z.discriminatedUnion("kind", [
			z.strictObject({ kind: z.literal("report"), call: callSchema, update: progressUpdateSchema,
				digest: z.hex().length(64).optional() }),
			z.strictObject({ kind: z.literal("recheck"), taskId: idSchema, taskStepId: idSchema.optional() }),
		]),
	}),
	z.strictObject({
		type: z.literal("turn.started"), turnId: idSchema, prompt: z.string(), inputId: idSchema.optional(),
		model: z.strictObject({
			modelName: idSchema, apiType: z.enum(["chat-completions", "responses"]).optional(),
			provider: z.enum(["openai", "deepseek", "openai-compatible"]).optional(),
			deepseekChat: z.boolean().optional(), webSearch: z.boolean().optional(),
			reasoningEffort: z.enum(["none", "minimal", "low", "medium", "high", "xhigh", "max"]).optional(),
			contextWindow: countSchema.optional(), maxOutputTokens: countSchema.optional(),
		}).optional(),
		rerunOf: z.strictObject(operationIds).optional(), references: z.array(fileReferenceSchema).optional(),
		approvedPlan: planProposalSchema.optional(),
	}),
	z.strictObject({
		type: z.literal("tool.started"), turnId: idSchema, call: callSchema, tool: idSchema,
		input: previewSchemas.input, target: z.string().max(160), lead: previewSchemas.text.optional(),
	}),
	z.strictObject({
		type: z.literal("tool.finished"), turnId: idSchema, call: callSchema, receipt: previewSchemas.result,
	}),
	z.strictObject({
		type: z.literal("operation.started"), ...operationIds, tool: idSchema,
		target: z.json(), call: callSchema.optional(),
	}),
	z.strictObject({ type: z.literal("operation.finished"), ...operationIds, result: z.json() }),
	z.strictObject({ type: z.literal("job.finished"), ...operationIds, result: executionReportSchema }),
	z.strictObject({
		type: z.literal("turn.finished"), turnId: idSchema, status: z.enum(["completed", "failed", "cancelled"]),
		text: z.string(), partial: previewSchemas.text.optional(), reportedJobs: z.array(idSchema).max(8).optional(),
		history: historySchema.optional(), usage: usageSchema.optional(),
		budget: budgetSchema.optional(), rerunFailure: failureSchema.optional(),
		plan: planStateSchema.optional(), attempts: z.array(attemptSchema).optional(),
	}),
]);

export const sessionEventSchema: z.ZodType<ISessionEvent> = z.strictObject({
	version: z.literal([1, 2, 3, 4, 5]), sessionId: idSchema, seq: z.int().positive(),
	at: z.iso.datetime(), data: sessionDataSchema,
});

/**
 * 判断记录是否包含旧版无法解释的轮次元数据
 * @param data 要写入或验证的事件
 */
export function needsSessionVersionTwo(data: TSessionEventData): boolean {
	return (data.type === "turn.started" && (data.rerunOf !== undefined || data.references !== undefined)) ||
		(data.type === "turn.finished" && (data.budget !== undefined || data.rerunFailure !== undefined));
}

/**
 * 判断记录是否需要规划或会话偏好的版本三格式
 * @param data 要写入或验证的事件
 */
export function needsSessionVersionThree(data: TSessionEventData): boolean {
	return data.type === "session.preferences" || data.type === "plan.changed" ||
		(data.type === "turn.started" && data.approvedPlan !== undefined) ||
		(data.type === "turn.finished" && data.plan !== undefined);
}

/**
 * 区分旧版日志与新增的输入、请求、调用归属
 * @param data 即将读取或写入的会话事件
 */
export function needsSessionVersionFour(data: TSessionEventData): boolean {
	return (data.type === "turn.started" && (data.inputId !== undefined || data.model !== undefined)) ||
		(data.type === "operation.started" && data.call !== undefined) ||
		(data.type === "turn.finished" && data.attempts !== undefined);
}

/**
 * 新的工具边界和部分正文需要能按顺序回放的日志格式
 * @param data 已通过结构校验的事件
 */
export function needsSessionVersionFive(data: TSessionEventData): boolean {
	return data.type === "tool.started" || data.type === "tool.finished" || data.type === "progress.updated" ||
		(data.type === "turn.finished" && (data.partial !== undefined || data.reportedJobs !== undefined));
}

/**
 * 从有效日志前缀提取最后一次配置的各项会话偏好
 * @param events 已通过格式检查的日志
 */
export function readSessionPreferences(events: readonly ISessionEvent[]): ISessionPreferences {
	let current: ISessionPreferences = {};
	for (const event of events) {
		if (event.data.type === "session.preferences") {
			current = { ...current, ...event.data.preferences };
		}
	}

	return current;
}

/**
 * 提取较新日志的只读身份，不推定其余字段兼容
 * @param value 已识别版本较新的 JSON 记录
 */
function futureIdentity(value: unknown): IFutureSessionIdentity | undefined {
	const identity: z.ZodSafeParseResult<TFutureSessionEnvelope> = z.object({
		sessionId: idSchema, seq: z.literal(1), at: z.iso.datetime(),
		data: z.object({ type: z.literal("session.created"), workspace: workspaceSchema }),
	}).safeParse(value);
	return identity.success
		? { sessionId: identity.data.sessionId, at: identity.data.at, workspace: identity.data.data.workspace }
		: undefined;
}

/** 日志记录超过当前支持的版本，必须保留原文件 */
export class SessionFormatVersionError extends Error {
	/** 首条事件身份完全兼容时提供归属，无法识别时省略 */
	public readonly identity: IFutureSessionIdentity | undefined;

	/**
	 * 记录无法回放的版本和仍可核对的工作区身份
	 * @param version 日志使用的较新版本
	 * @param raw 已解析的原始 JSON 事件
	 */
	public constructor(version: number, raw: unknown) {
		super(`会话日志使用较新的版本 ${String(version)}，当前只能查看已有记录。`);
		this.identity = futureIdentity(raw);
	}
}

/**
 * 解码一条完整的 JSONL 事件，在通用字段可读时区分更新版本
 * @param line 不含换行符的 UTF-8 事件原文
 */
export function parseSessionEvent(line: string): ISessionEvent {
	const raw: unknown = JSON.parse(line);
	if (raw instanceof Object && "version" in raw && typeof raw.version === "number"
		&& Number.isSafeInteger(raw.version) && raw.version > 5) {
		throw new SessionFormatVersionError(raw.version, raw);
	}

	const event: ISessionEvent = sessionEventSchema.parse(raw);
	if ((event.version < 5 && needsSessionVersionFive(event.data)) ||
		(event.version < 4 && needsSessionVersionFour(event.data)) ||
		(event.version < 3 && needsSessionVersionThree(event.data)) ||
		(event.version === 1 && needsSessionVersionTwo(event.data))) {
		throw new Error("旧版会话事件含有新版轮次元数据。");
	}

	return event;
}
