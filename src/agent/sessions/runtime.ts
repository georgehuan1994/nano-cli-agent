import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

import { traceTurn } from "../../laminar.js";
import type { IOpenAIConfig, ITokenUsageInfo } from "../../types.js";
import { type IHistoryCommit, SessionHistory } from "../context/sessionHistory.js";
import {
	ExecutionSession, type IExecutionSessionOptions, type IHostApproval, type THostApprover,
} from "../execution/session.js";
import type {
	IExecutionCallContext, IExecutionReport, IRecordedExecution, TExecutionIntent, TRecordedExecutionResult,
} from "../execution/types.js";
import { type IRunResult, runAgent, type TToolEvent } from "../runAgent.js";
import {
	findProjectInstructionsPath, type IProjectInstructions, readProjectInstructions,
} from "../system/projectInstructions.js";
import { type ISessionRecovery, recoverSession, recoveryContext } from "./recovery.js";
import type { ISessionJournal, ISessionWorkspace, TSessionEventData } from "./store.js";

interface IActiveTurn {
	/** 轮次在日志中的稳定身份 */
	readonly id: string;
	/** 负责结束本轮请求与工具的取消信号 */
	readonly lifetime: AbortController;
	/** 成功轮次的完整结果已经持久化，晚到的取消不再更改该结果 */
	completed?: IRunResult;
}

export type TRuntimeEvent = {
	/** 只给界面提供即时变化，磁盘只保存结构化的轮次终态 */
	readonly type: "update";
} | {
	/** 已保存用户输入，开始调度新轮次 */
	readonly type: "turn.started";
	/** 当前轮次的编号，用于识别迟到的结果 */
	readonly id: string;
	/** 用户实际发送的输入 */
	readonly prompt: string;
} | {
	/** 当前流式响应片段 */
	readonly type: "token";
	/** 追加到预览的正文 */
	readonly text: string;
} | {
	/** SDK 工具事件仅服务实时显示 */
	readonly type: "tool";
	/** 用于更新相同调用的界面事件 */
	readonly event: TToolEvent;
} | {
	/** 可信执行边界确认了操作进度，即使工具返回尚未交回模型 */
	readonly type: "effect";
	/** 执行实际动作的轮次 */
	readonly turnId: string;
	/** 操作的本地 ID */
	readonly id: string;
	/** 与实时工具行相关时使用的 SDK 调用 ID */
	readonly toolCallId: string | undefined;
	/** 已记录的实际目标 */
	readonly intent: TExecutionIntent;
	/** 生效结果或后来结算的作业，缺失时仍待确认 */
	readonly result: TRecordedExecutionResult | undefined;
} | {
	/** 本轮结束，等待界面定稿 */
	readonly type: "turn.finished";
	/** 用于区分失败和取消 */
	readonly status: "completed" | "failed" | "cancelled";
	/** 最终答复或诊断 */
	readonly text: string;
};

export type TRuntimeListener = (event: TRuntimeEvent) => void;

export interface ISessionRuntimeOptions extends Omit<IExecutionSessionOptions, "recordExecution"> {
	/** 交互模型的网关配置 */
	readonly config: IOpenAIConfig;
	/** 正常交互使用的日志，直接调用运行时可省略 */
	readonly journal?: ISessionJournal;
	/** 本次打开时工作区的实际 Git 状态 */
	readonly workspace?: ISessionWorkspace;
}

/**
 * 从异常提取可在终端展示的原因
 * @param error 原始异常
 * @param fallback 普通异常缺少文本时使用的说明
 */
function errorMessage(error: unknown, fallback: string): string {
	return error instanceof Error ? error.message : fallback;
}

/**
 * 展示分支及短提交号，以区分同一分支内前进后的工作区
 * @param workspace 已读取的 Git 状态
 */
function describeRevision(workspace: ISessionWorkspace): string {
	const head: string = workspace.head?.slice(0, 12) ?? "";
	return `${workspace.branch ?? "无分支"}${head === "" ? "" : ` (${head})`}`;
}

/** 独立调度模型轮次，持有执行会话、历史和持久化所有权 */
export class SessionRuntime {
	/** 同一会话的工具、权限和后台作业 */
	public readonly execution: ExecutionSession;
	/** 从已经提交的日志中取得的会话身份 */
	public readonly sessionId: string | undefined;
	/** 启动时用于初始化界面的恢复快照 */
	public readonly recovery: ISessionRecovery;
	readonly #config: IOpenAIConfig;
	readonly #traceId: string;
	readonly #journal: ISessionJournal | undefined;
	readonly #history: SessionHistory = new SessionHistory();
	readonly #scope: AsyncLocalStorage<IActiveTurn> = new AsyncLocalStorage();
	readonly #listeners: Set<TRuntimeListener> = new Set();
	readonly #approve: THostApprover | undefined;
	#active: IActiveTurn | undefined;
	#activeTask: Promise<void> | undefined;
	#closing: Promise<void> | undefined;
	#checkingRules: Promise<string | undefined> | undefined;
	#rules: string = "尚未检查";
	#recoveredInput: string | undefined;
	#notice: string | undefined;
	#storageFailure: string | undefined;
	#usage: ITokenUsageInfo | undefined;

	/**
	 * 装入已提交历史，建立新的执行会话和权限边界
	 * @param options 当前工作区、可用后端和已打开的会话日志
	 */
	public constructor(options: ISessionRuntimeOptions) {
		this.#config = options.config;
		this.#approve = options.approveHost;
		this.#journal = options.journal;
		this.sessionId = this.#journal?.id;
		this.#traceId = this.sessionId ?? randomUUID();
		this.recovery = recoverSession(this.#journal?.events ?? []);
		this.#recoveredInput = recoveryContext(this.recovery);
		this.#restoreHistory(options.workspace);
		this.execution = new ExecutionSession({
			workspaceRoot: options.workspaceRoot,
			...(options.initialScope === undefined ? {} : { initialScope: options.initialScope }),
			...(options.backend === undefined ? {} : { backend: options.backend }),
			approveHost: this.#approveHost.bind(this), recordExecution: this.#recordExecution.bind(this),
		});
	}

	/** 是否正在运行一个模型轮次 */
	public get busy(): boolean {
		return this.#active !== undefined;
	}

	/** 当前规则路径或最近一次读取结果 */
	public get projectInstructions(): string {
		return this.#rules;
	}

	/** 最新成功轮次的模型用量 */
	public get usage(): ITokenUsageInfo | undefined {
		return this.#usage;
	}

	/** 已恢复的工作区变化和日志状态 */
	public get notice(): string | undefined {
		return this.#storageFailure ?? this.#notice;
	}

	/** 日志发生故障或由另一进程持有时，保留查看能力 */
	public get readOnly(): boolean {
		return this.#journal?.readOnlyReason !== undefined || this.#storageFailure !== undefined;
	}

	/**
	 * 订阅传给显示层的事实与流式更新
	 * @param listener 消费一次运行时事件的视图监听器
	 */
	public subscribe(listener: TRuntimeListener): () => void {
		this.#listeners.add(listener);
		/** 停止当前视图的监听 */
		const unsubscribe: () => void = (): void => {
			this.#listeners.delete(listener);
		};

		return unsubscribe;
	}

	/**
	 * 先持久化用户输入，再运行其单独的模型轮次
	 * @param prompt 未经裁剪的用户原始输入
	 */
	public async startTurn(prompt: string): Promise<void> {
		if (this.busy || this.readOnly || this.#closing !== undefined) {
			return;
		}

		const turn: IActiveTurn = { id: randomUUID(), lifetime: new AbortController() };
		try {
			this.#append({ type: "turn.started", turnId: turn.id, prompt });
		} catch {
			return;
		}

		this.#active = turn;
		this.#rules = "正在读取";
		this.#checkingRules = undefined;
		const task: Promise<void> = this.#scope.run(turn, this.#runTurn.bind(this, turn, prompt));
		this.#activeTask = task;
		this.#emit({ type: "turn.started", id: turn.id, prompt });
		try {
			await task;
		} finally {
			if (this.#activeTask === task) {
				this.#activeTask = undefined;
			}
		}
	}

	/** 取消当前还未提交终态的模型轮次 */
	public cancelTurn(): void {
		if (this.#active?.completed === undefined) {
			this.#active?.lifetime.abort();
		}
	}

	/** 空闲时刷新规则路径，活动轮次继续显示自己冻结的规则 */
	public async checkProjectInstructions(): Promise<void> {
		if (this.busy || this.#checkingRules !== undefined) {
			return;
		}

		const check: Promise<string | undefined> = findProjectInstructionsPath(this.execution.workspaceRoot);
		this.#checkingRules = check;
		let description: string;
		try {
			description = await check ?? "未发现";
		} catch (error) {
			description = errorMessage(error, "无法检查规则文件");
		}

		if (this.#checkingRules === check) {
			this.#checkingRules = undefined;
			this.#rules = description;
			this.#emit({ type: "update" });
		}
	}

	/** 停止模型与作业，待可信边界回报结束后释放写入权 */
	public close(): Promise<void> {
		this.cancelTurn();
		this.#closing ??= this.#closePending();
		return this.#closing;
	}

	/** 在释放日志前同时等待模型轮次和执行会话退出 */
	async #closePending(): Promise<void> {
		const settled: PromiseSettledResult<void>[] =
			await Promise.allSettled([this.#activeTask ?? Promise.resolve(), this.execution.close()]);
		await this.#journal?.close();
		for (const result of settled) {
			if (result.status === "rejected") {
				throw result.reason;
			}
		}
	}

	/**
	 * 复原成功的完整模型消息组，并组织恢复时的只读和分支提示
	 * @param workspace 此次打开会话时的实时工作区信息
	 */
	#restoreHistory(workspace: ISessionWorkspace | undefined): void {
		const notices: string[] = [];
		const reason: string | undefined = this.#journal?.readOnlyReason;
		if (reason !== undefined) {
			notices.push(`只读会话：${reason}`);
		}

		for (const turn of this.recovery.turns) {
			if (turn.finish?.status === "completed" && turn.finish.history !== undefined) {
				try {
					this.#history.restore(turn.finish.history);
					this.#usage = turn.finish.usage;
				} catch (error) {
					this.#storageFailure = `只读会话：${errorMessage(error, "无法恢复模型历史")}`;
					break;
				}
			}
		}

		const created: TSessionEventData | undefined = this.#journal?.events[0]?.data;
		if (workspace !== undefined && created?.type === "session.created" &&
			(created.workspace.branch !== workspace.branch || created.workspace.head !== workspace.head)) {
			notices.push(`Git 现场已变化 · 上次 ${describeRevision(created.workspace)} · 当前 ${describeRevision(workspace)}`);
		}

		if (this.recovery.lastJobAt !== undefined) {
			notices.push(`上次命令结算 ${this.recovery.lastJobAt}`);
		}

		if (this.#recoveredInput !== undefined) {
			notices.push("已恢复未完成轮次 · 发送新消息后可继续");
		}

		this.#notice = notices.length === 0 ? undefined : notices.join(" · ");
	}

	/**
	 * 让审批只在当前运行时拥有的轮次内生效
	 * @param request 已绑定准确动作的宿主申请
	 * @param signal 执行层提供的申请失效信号
	 */
	#approveHost(request: IHostApproval, signal: AbortSignal): ReturnType<THostApprover> {
		const turn: IActiveTurn | undefined = this.#scope.getStore();
		if (turn === undefined || turn !== this.#active || this.#approve === undefined ||
			request.toolCallId === undefined) {
			return Promise.resolve("deny");
		}

		return this.#approve(request, AbortSignal.any([turn.lifetime.signal, signal]));
	}

	/**
	 * 同步提交事实，日志失效时阻止该运行时继续执行
	 * @param data 经过可信边界确认的会话事件
	 */
	#append(data: TSessionEventData): void {
		if (this.#storageFailure !== undefined) {
			throw new Error(this.#storageFailure);
		}

		try {
			this.#journal?.append(data);
		} catch (error) {
			this.#storageFailure = `会话写入失败，已停止调度。请核对已经执行的操作。 ${errorMessage(error, "")}`;
			this.cancelTurn();
			this.#emit({ type: "update" });
			throw error;
		}
	}

	/**
	 * 持久化有效操作的意图，返回始终归属于该操作的结算回调
	 * @param intent 执行层已授权并解析的实际操作
	 * @param context 提供 SDK 调用 ID 以更新实时工具记录
	 */
	#recordExecution(
		intent: TExecutionIntent, context: IExecutionCallContext | undefined,
	): IRecordedExecution | undefined {
		const turn: IActiveTurn | undefined = this.#scope.getStore();
		if (this.#journal === undefined) {
			return undefined;
		}

		if (turn === undefined) {
			throw new Error("缺少执行操作所属的会话轮次。");
		}

		const id: string = randomUUID();
		const turnId: string = turn.id;
		let settlement: IExecutionReport | undefined;
		this.#append({
			type: "operation.started", turnId, operationId: id, tool: intent.tool, target: intent,
		});
		this.#emit({ type: "effect", id, turnId, toolCallId: context?.toolCallId, intent, result: undefined });
		type TCompletion = Extract<TSessionEventData, { type: "operation.finished" | "job.finished" }>;
		/**
		 * 在磁盘异常时仍通报实际结果，保留核对已经发生的动作所需的信息
		 * @param data 后端返回的单个操作或进程结果
		 * @param result 当前可确认的执行结果
		 */
		const publish: (data: TCompletion, result: TRecordedExecutionResult) => void = (
			data: TCompletion, result: TRecordedExecutionResult,
		): void => {
			try {
				this.#append(data);
			} catch {
				// 写入失败已冻结调度，界面仍需要收到后端确认过的结果
			}

			this.#emit({
				type: "effect", id, turnId, toolCallId: context?.toolCallId, intent, result: settlement ?? result,
			});
		};

		/**
		 * 记录操作本身的确定结果
		 * @param result 后端或执行会话返回的结果
		 */
		function finish(result: TRecordedExecutionResult): void {
			publish({ type: "operation.finished", turnId, operationId: id, result }, result);
		}

		/**
		 * 在实际进程退出后补齐后台命令结果
		 * @param result 作业管理器结算时的报告
		 */
		function settle(result: IExecutionReport): void {
			settlement = result;
			publish({ type: "job.finished", turnId, operationId: id, result }, result);
		}

		return { finish, settle };
	}

	/**
	 * 读取本轮规则并执行模型，及时保存成功、失败或取消的终态
	 * @param turn 当前模型轮次
	 * @param prompt 用户输入的原文
	 */
	async #runTurn(turn: IActiveTurn, prompt: string): Promise<void> {
		const signal: AbortSignal = turn.lifetime.signal;
		let status: Extract<TRuntimeEvent, { type: "turn.finished" }>["status"] = "completed";
		let text: string;
		try {
			const instructions: IProjectInstructions | undefined =
				await readProjectInstructions(this.execution.workspaceRoot, signal);
			signal.throwIfAborted();
			this.#rules = instructions?.path ?? "未发现";
			this.#emit({ type: "update" });

			/** 将已固定的指令、历史和恢复材料交给模型 */
			const run: () => Promise<IRunResult> = (): Promise<IRunResult> =>
				this.#request(turn, prompt, instructions);
			const result: IRunResult = await traceTurn(this.#traceId, run);
			this.#usage = result.usage;
			this.#recoveredInput = undefined;
			text = result.text;
		} catch (error) {
			if (turn.completed !== undefined) {
				// 日志已经提交成功，追踪层或取消信号的迟到结果不更改轮次终态
				this.#usage = turn.completed.usage;
				this.#recoveredInput = undefined;
				text = turn.completed.text;
			} else {
				({ status, text } = this.#failTurn(turn, error));
			}
		}

		this.#active = undefined;
		this.#emit({ type: "turn.finished", status, text });
	}

	/**
	 * 保留失败或取消原因，不提交不完整的模型消息组
	 * @param turn 当前尚未提交终态的轮次
	 * @param error 规则读取、网关请求或持久化返回的错误
	 */
	#failTurn(
		turn: IActiveTurn, error: unknown,
	): Pick<Extract<TRuntimeEvent, { type: "turn.finished" }>, "status" | "text"> {
		const cancelled: boolean = turn.lifetime.signal.aborted;
		if (this.#rules === "正在读取") {
			this.#rules = cancelled ? "读取已取消" : "读取失败";
		}

		const status: "cancelled" | "failed" = cancelled && this.#storageFailure === undefined ? "cancelled" : "failed";
		const text: string = status === "cancelled" ? "可以继续输入，先前的会话记录已保留。"
			: this.#storageFailure ?? errorMessage(error, "请求失败，请重试。");
		try {
			this.#append({ type: "turn.finished", turnId: turn.id, status, text });
		} catch {
			return { status: "failed", text: this.#storageFailure ?? text };
		}

		return { status, text };
	}

	/**
	 * 连接单个模型轮次的实时事件与持久化提交
	 * @param turn 运行时持有的轮次
	 * @param prompt 原始的新消息
	 * @param instructions 在轮次开始时冻结的项目规则
	 */
	#request(turn: IActiveTurn, prompt: string, instructions: IProjectInstructions | undefined): Promise<IRunResult> {
		/**
		 * 只在当前轮次仍有效时推送模型增量
		 * @param token 新收到的一个文本片段
		 */
		const onToken: (token: string) => void = (token: string): void => {
			if (!turn.lifetime.signal.aborted) {
				this.#emit({ type: "token", text: token });
			}
		};

		/**
		 * SDK 事件供当前显示，落盘由可信执行边界负责
		 * @param event 模型工具流的增量
		 */
		const onToolEvent: (event: TToolEvent) => void = (event: TToolEvent): void => {
			if (!turn.lifetime.signal.aborted) {
				this.#emit({ type: "tool", event });
			}
		};

		/**
		 * 成功轮次与其完整历史、摘要放在一条同步事件中
		 * @param history 新的完整消息组及其摘要
		 * @param result 用户可见的最终答复和用量
		 */
		const beforeCommit: (history: IHistoryCommit, result: IRunResult) => void = (
			history: IHistoryCommit, result: IRunResult,
		): void => {
			this.#append({
				type: "turn.finished", turnId: turn.id, status: "completed", text: result.text, history, usage: result.usage,
			});
			turn.completed = result;
		};

		const input: string = this.#recoveredInput === undefined
			? prompt : `${this.#recoveredInput}\n\n当前用户输入：\n${prompt}`;
		return runAgent(this.#config, this.#history, input, {
			onToken, onToolEvent, beforeCommit, abortSignal: turn.lifetime.signal, executionSession: this.execution,
			...(instructions === undefined ? {} : { projectInstructions: instructions }),
		});
	}

	/**
	 * 向当前视图发布运行事实
	 * @param event 供当前状态或对话渲染的事件
	 */
	#emit(event: TRuntimeEvent): void {
		for (const listener of this.#listeners) {
			listener(event);
		}
	}
}
