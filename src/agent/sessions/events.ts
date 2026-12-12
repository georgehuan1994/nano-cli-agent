import { modelMessageSchema } from "ai";
import { z } from "zod";

import type { IOpenAIConfig, ITokenUsageInfo, TReasoningEffort } from "../../types.js";
import type { IHistoryCommit, IHistoryItem } from "../context/sessionHistory.js";
import { patchResultSchema } from "../execution/patchResult.js";
import type {
	IExecutionFailure, IExecutionReport, IReadFileVersion, TExecutionIntent, TRecordedExecutionResult,
} from "../execution/types.js";
import type { ICallReference, ICallSummary, IRequestAttempt } from "../modelRequests.js";
import type { ITurnBudgetSnapshot } from "../turnBudget.js";
import { type IPlanProposal, type IPlanState, planDetailsSchema, planQuestionSchema } from "./plan.js";
import {
	approvedProgress, type ITaskProgress, progressUpdateSchema, recordProgress, type TProgressChange,
} from "./progress.js";
import { callKey, previewSchemas, type TToolReceipt } from "./timeline.js";
import {
	type TVerificationCheck, type TVerificationVersion, verificationCheckSchema,
	verificationVersionSchema,
} from "./verification.js";
import type { ISessionWorkspace } from "./workspace.js";

export interface IVerificationSource {
	/** 原操作所在的轮次 */
	readonly turnId: string;
	/** 用户明确选择重跑的操作 */
	readonly operationId: string;
}

export interface ISessionFileReference {
	/** 正式接纳的引用对应的完整原文件摘要 */
	readonly readVersion?: IReadFileVersion | undefined;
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
	/** 用户选定的检查在派发前绑定当时版本，检查结果只取真实命令收据 */
	readonly type: "check.started";
	/** 用户任务或明确重跑的轮次 */
	readonly turnId: string;
	/** 预留给本次命令的唯一操作编号 */
	readonly operationId: string;
	/** 同一检查的基线、实施后检查、有限修正复验和手动重跑 */
	readonly phase: "baseline" | "verify" | "repair" | "rerun";
	/** 用户选定的入口、范围与断言 */
	readonly check: TVerificationCheck;
	/** 当次入口的实际命令，重开会话时不依赖当前安装目录 */
	readonly command: string;
	/** 启动前从本地读取的工作区版本 */
	readonly before: TVerificationVersion;
} | {
	/** 本次检查已结束等待并核对现场，缺少该记录不能推断验收通过 */
	readonly type: "check.finished";
	/** 与开始事件一致的轮次 */
	readonly turnId: string;
	/** 对应检查及实际命令的编号 */
	readonly operationId: string;
	/** 结束等待后的工作区版本 */
	readonly after: TVerificationVersion;
	/** 未取得作业收据时的具体原因 */
	readonly failure?: IExecutionFailure | undefined;
} | {
	/** 已实际观察到文件或环境变化，原验收结果不能因文件回退而自动生效 */
	readonly type: "check.invalidated";
	/** 原始检查的轮次 */
	readonly turnId: string;
	/** 已经结算且观察到版本变化的检查 */
	readonly operationId: string;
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
	/** 工具读取时经同一文件句柄确认的原始字节版本 */
	readonly readVersion?: IReadFileVersion | undefined;
} | {
	/** 在允许有副作用的工具执行前写入的意图 */
	readonly type: "operation.started";
	/** 实际执行所对应的模型请求与调用，人工重跑时省略 */
	readonly call?: ICallReference | undefined;
	/** 调用工具的轮次编号 */
	readonly turnId: string;
	/** 本次操作的稳定编号 */
	readonly operationId: string;
	/** 执行层确认的工具名、授权范围与实际目标 */
	readonly target: TExecutionIntent;
} | {
	/** 工具已确认的结果，允许晚于轮次终态到达 */
	readonly type: "operation.finished";
	/** 最初发起操作的轮次编号 */
	readonly turnId: string;
	/** 对应意图事件的操作编号 */
	readonly operationId: string;
	/** 工具返回的 JSON 值 */
	readonly result: TRecordedExecutionResult;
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

/** 从创建到结算统一使用这一种会话格式 */
export const SESSION_FORMAT_VERSION: number = 6;

export interface ISessionEvent {
	/** JSONL 事件格式版本 */
	readonly version: number;
	/** 事件所属的稳定会话编号 */
	readonly sessionId: string;
	/** 从 1 开始连续递增的单会话序号 */
	readonly seq: number;
	/** UTC ISO 8601 事件时间 */
	readonly at: string;
	/** 按事件种类解析的业务数据 */
	readonly data: TSessionEventData;
}

type TCompletion = "operation.finished" | "job.finished";

interface IToolPosition extends ICallReference {
	/** 同一调用不能以另一个工具名越过执行边界 */
	readonly tool: string;
}

interface ITurnOrder {
	/** 已在本轮预留的内置检查，结算后保留编号以拒绝重用 */
	readonly checks: Map<string, Extract<TSessionEventData, { type: "check.started" }> | undefined>;
	/** 已派发且尚未汇报的进度调用，单次调用只允许生效一次 */
	readonly progressCalls: Set<string>;
	/** 已分配位置的工具调用，用于校验结果配对 */
	readonly tools: Map<string, IToolPosition>;
	/** 已获得结果或真实执行意图的调用 */
	readonly resolved: Set<string>;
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
	if (turn.verification && attempts === undefined && data.budget === undefined) {
		return;
	}

	if (attempts === undefined || data.budget === undefined || turn.verification) {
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

	if (data.budget.requests !== requests) {
		throw new Error("会话日志中的模型请求数与实际尝试不符。");
	}

	for (const call of turn.tools.values()) {
		const attempt: IRequestAttempt | undefined = attempts[call.attemptId - 1];
		const summary: ICallSummary | undefined = attempt?.calls?.[call.index];
		if (attempt?.stepId !== call.stepId || summary?.toolCallId !== call.toolCallId ||
			summary.toolName !== call.tool) {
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
	const prior: IToolPosition | undefined = turn.tools.get(key);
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
	} else {
		if (prior?.toolCallId !== data.call.toolCallId || prior.attemptId !== data.call.attemptId) {
			throw new Error("会话日志工具结果缺少对应调用。");
		}

		if (data.readVersion !== undefined && (prior.tool !== "readFile" || data.receipt.state !== "done")) {
			throw new Error("会话日志中只有成功的 readFile 能登记文件版本。");
		}

		turn.progressCalls.delete(key);
		turn.resolved.add(key);
	}
}

/**
 * 模型触发的副作用必须与之前登记的工具位置一一对应
 * @param turn 记录本次调用的模型轮次
 * @param data 执行层即将派发的意图
 */
function bindOperation(turn: ITurnOrder, data: Extract<TSessionEventData, { type: "operation.started" }>): void {
	const call: ICallReference | undefined = data.call;
	if (call === undefined) {
		throw new Error("会话日志中的模型操作缺少调用身份。");
	}

	const key: string = callKey(data.turnId, call);
	const prior: IToolPosition | undefined = turn.tools.get(key);
	if (prior?.toolCallId !== call.toolCallId || prior.attemptId !== call.attemptId ||
		turn.resolved.has(key) || prior.tool !== data.target.tool) {
		throw new Error("会话日志操作与工具条目身份不符。");
	}

	turn.resolved.add(key);
}

/**
 * 内置检查只能使用预留身份启动绑定的工作区命令，模型与手工重跑均不能冒用
 * @param turn 本次实际执行所归属的轮次
 * @param data 即将执行的操作意图
 */
function bindCheck(turn: ITurnOrder, data: Extract<TSessionEventData, { type: "operation.started" }>): void {
	const check: Extract<TSessionEventData, { type: "check.started" }> | undefined = turn.checks.get(data.operationId);
	if (check === undefined || data.call !== undefined || data.target.tool !== "execCommand" ||
		data.target.request.action.kind !== "command" || data.target.request.inputMode !== "none" ||
		data.target.request.scope !== "workspace" || data.target.request.cwd !== check.before.root ||
		data.target.request.workspaceRoot !== check.before.root || !check.before.complete ||
		data.target.request.action.command !== check.command) {
		throw new Error("验收项与实际命令、版本或执行范围不符。");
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
	 * 分开核对模型输入和人工重跑，只有模型输入分配请求身份
	 * @param data 已校验结构的轮次开始事件
	 */
	#startTurn(data: Extract<TSessionEventData, { type: "turn.started" }>): void {
		if (this.#turns.has(data.turnId)) {
			throw new Error("会话日志的轮次编号重复。");
		}

		if (data.approvedPlan !== undefined && data.approvedPlan.version <= this.#approvedVersion) {
			throw new Error("会话日志重复使用了早先批准的版本。");
		}

		const source: IVerificationSource | undefined = data.rerunOf;
		if (source === undefined && (data.inputId === undefined || data.model === undefined)) {
			throw new Error("会话日志中的模型轮次缺少输入编号或模型。");
		}

		if (source !== undefined && (data.model !== undefined || data.references !== undefined ||
			data.approvedPlan !== undefined ||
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
			finished: false, operations: new Map(), checks: new Map(), verification: source !== undefined,
			tools: new Map(), resolved: new Set(), progressCalls: new Set(),
		});
	}

	/**
	 * 验证新事件是否可追加，并登记它的轮次或操作状态
	 * @param data 已验证结构的业务事件
	 */
	public record(data: TSessionEventData): void {
		if (data.type === "plan.changed") {
			// 进入新的规划即停止沿用原批准版本，退出也不恢复
			this.#progress = undefined;
			return;
		}

		if (data.type === "session.created" || data.type === "session.preferences") {
			return;
		}

		if (data.type === "turn.started") {
			this.#startTurn(data);
			return;
		}

		const turn: ITurnOrder | undefined = this.#turns.get(data.turnId);
		if (turn === undefined) {
			throw new Error("会话日志引用了尚未开始的轮次。");
		}

		if (data.type === "check.started") {
			if (turn.finished || turn.checks.has(data.operationId) || turn.operations.has(data.operationId) ||
				turn.verification !== (data.phase === "rerun")) {
				throw new Error("验收项操作编号或所属轮次无效。");
			}

			turn.checks.set(data.operationId, data);
			return;
		}

		if (data.type === "check.invalidated") {
			if (!turn.checks.has(data.operationId) || turn.checks.get(data.operationId) !== undefined) {
				throw new Error("失效记录缺少已完成的检查。");
			}

			return;
		}

		if (data.type === "check.finished") {
			const receipts: Set<TCompletion> | undefined = turn.operations.get(data.operationId);
			if (turn.finished || !turn.checks.get(data.operationId) ||
				(data.failure === undefined && (receipts === undefined || receipts.size === 0))) {
				throw new Error("验收项缺少对应的执行记录或失败原因。");
			}

			turn.checks.set(data.operationId, undefined);
			return;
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
			if (data.plan !== undefined) {
				this.#progress = undefined;
			}

			turn.finished = true;
			return;
		}

		const completions: Set<TCompletion> | undefined = turn.operations.get(data.operationId);
		if (data.type === "operation.started") {
			if (completions !== undefined || turn.finished) {
				throw new Error("会话日志中的操作重复或在轮次结束后启动。");
			}

			if (turn.checks.has(data.operationId)) {
				bindCheck(turn, data);
			} else if (turn.verification) {
				if (data.call !== undefined || (data.target.tool !== "execCommand" && data.target.tool !== "runCode")) {
					throw new Error("重新验证只能直接运行已确认的命令。");
				}
			} else {
				bindOperation(turn, data);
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
const readVersionSchema: z.ZodType<IReadFileVersion> = z.strictObject({ path: idSchema, digest: z.hex().length(64) });
const fileReferenceSchema: z.ZodType<ISessionFileReference> = z.strictObject({
	readVersion: readVersionSchema.optional(),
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
const scopeSchema: z.ZodType<"workspace" | "host"> = z.enum(["workspace", "host"]);
const jobTarget = { jobId: idSchema, cwd: idSchema, scope: scopeSchema } satisfies z.ZodRawShape;
const launchFields = {
	workspaceRoot: idSchema, cwd: idSchema, description: z.string(), scope: scopeSchema,
	inputMode: z.enum(["none", "pipe", "pty"]),
} satisfies z.ZodRawShape;

// 执行层的唯一意图同时决定工具身份和可重跑的动作，审阅时无需猜测命令类型
const intentSchema: z.ZodType<TExecutionIntent> = z.discriminatedUnion("tool", [
	z.strictObject({ tool: z.literal("execCommand"), request: z.strictObject({
		...launchFields, action: z.strictObject({ kind: z.literal("command"), command: idSchema }),
	}) }),
	z.strictObject({ tool: z.literal("runCode"), request: z.strictObject({
		...launchFields, action: z.strictObject({
			kind: z.literal("code"), language: z.enum(["javascript", "python"]), source: idSchema,
		}),
	}) }),
	// 预检冲突时后端不授权任何目标，仍会返回需要持久化的冲突收据
	z.strictObject({ tool: z.literal("applyPatch"), scope: scopeSchema, paths: z.array(idSchema) }),
	z.strictObject({ tool: z.literal("writeStdin"), ...jobTarget, inputBytes: countSchema, closeStdin: z.boolean() }),
	z.strictObject({ tool: z.literal("stopExecution"), ...jobTarget }),
]);

const operationResultSchema: z.ZodType<TRecordedExecutionResult> = z.union([
	executionReportSchema, failureSchema, patchResultSchema,
	z.strictObject({
		status: z.enum(["ok", "denied", "unavailable", "spawn_failed", "cancelled", "not_found", "invalid_input"]),
		wrote: z.boolean(), closed: z.boolean(), message: z.string().optional(),
	}),
]);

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
		type: z.literal("check.started"), ...operationIds, phase: z.enum(["baseline", "verify", "repair", "rerun"]),
		check: verificationCheckSchema, command: idSchema, before: verificationVersionSchema,
	}),
	z.strictObject({
		type: z.literal("check.finished"), ...operationIds, after: verificationVersionSchema,
		failure: failureSchema.optional(),
	}),
	z.strictObject({ type: z.literal("check.invalidated"), ...operationIds }),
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
			modelName: idSchema, apiType: z.enum(["chat-completions", "responses"]),
			provider: z.enum(["openai", "deepseek", "openai-compatible"]),
			deepseekChat: z.boolean(), webSearch: z.boolean(),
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
		readVersion: readVersionSchema.optional(),
	}),
	z.strictObject({
		type: z.literal("operation.started"), ...operationIds, target: intentSchema, call: callSchema.optional(),
	}),
	z.strictObject({ type: z.literal("operation.finished"), ...operationIds, result: operationResultSchema }),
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
	version: z.literal(SESSION_FORMAT_VERSION), sessionId: idSchema, seq: z.int().positive(),
	at: z.iso.datetime(), data: sessionDataSchema,
});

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

/** 其他格式整份拒绝，不将其前缀当作当前会话 */
export class SessionFormatVersionError extends Error {
	/** 提示用户新建会话，保留原日志 */
	public constructor() {
		super(`会话格式不受支持，当前仅支持 v${String(SESSION_FORMAT_VERSION)}，请新建会话。`);
	}
}

/**
 * 只解码当前格式的完整事件
 * @param line 不含换行符的 UTF-8 事件原文
 */
export function parseSessionEvent(line: string): ISessionEvent {
	const raw: unknown = JSON.parse(line);
	if (raw instanceof Object && "version" in raw && raw.version !== SESSION_FORMAT_VERSION) {
		throw new SessionFormatVersionError();
	}

	return sessionEventSchema.parse(raw);
}
