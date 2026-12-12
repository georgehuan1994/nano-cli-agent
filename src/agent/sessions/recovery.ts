import type { IExecutionReport, TExecutionIntent, TRecordedExecutionResult } from "../execution/types.js";
import type { ICallReference } from "../modelRequests.js";
import type { ISessionEvent, ISessionPreferences, IVerificationSource, TSessionEventData } from "./events.js";
import { initialPlanState, type IPlanState } from "./plan.js";
import { approvedProgress, type ITaskProgress, recordProgress } from "./progress.js";

type TFinishedTurn = Extract<TSessionEventData, { type: "turn.finished" }>;

export interface IRecordedEffect {
	/** 操作派发时已明确标记正在实施的步骤 */
	readonly taskStepId?: string;
	/** 关联原始工具调用，仅人工重跑没有模型调用 */
	readonly call?: ICallReference;
	/** 操作意图横跨启动、结果和作业退出使用的 ID */
	readonly id: string;
	/** 实际执行边界提交的目标和请求 */
	readonly target: TExecutionIntent;
	/** 本次工具已确认的返回内容，缺失时现场待核实 */
	result?: TRecordedExecutionResult;
	/** 实际后台作业退出后的结果 */
	settlement?: IExecutionReport;
	/** 工具已确认返回的 UTC 时间 */
	resultAt?: string;
	/** 后台作业结算的 UTC 时间 */
	settlementAt?: string;
}

export interface IRecordedTurn {
	/** 此轮最后一条确认的进度，重新规划后仍可查阅 */
	progress?: ITaskProgress;
	/** 已接收草稿的身份，用于重建接纳结果 */
	readonly inputId?: string;
	/** 保存原始用户输入的稳定轮次 ID */
	readonly id: string;
	/** 当时用户实际发送的文字 */
	readonly prompt: string;
	/** 用户确认直跑时关联的已有操作 */
	readonly rerunOf?: IVerificationSource;
	/** 按意图持久化顺序排列的操作 */
	readonly effects: Map<string, IRecordedEffect>;
	/** 已同步写入的轮次终态 */
	finish?: TFinishedTurn;
	/** 终态写入的 UTC 时间 */
	finishAt?: string;
}

export interface ISessionRecovery {
	/** 最近批准版本的实施进度 */
	readonly progress?: ITaskProgress | undefined;
	/** 可见会话记录按用户发送顺序排列 */
	readonly turns: readonly IRecordedTurn[];
	/** 最近一条实际作业结算的 ISO 时间 */
	readonly lastJobAt: string | undefined;
	/** 当前规划模式和可继续的提问 */
	readonly plan: IPlanState;
	/** 用户写入的会话偏好 */
	readonly preferences: ISessionPreferences;
}

/** 将恢复和实时事件归入同一组按轮次与操作编号索引的事实 */
export class SessionRecords {
	readonly #turns: Map<string, IRecordedTurn> = new Map();
	#lastJobAt: string | undefined;
	#plan: IPlanState = initialPlanState;
	#progress: ITaskProgress | undefined;
	#preferences: ISessionPreferences = {};

	/**
	 * 从已校验的日志前缀开始记录
	 * @param events 磁盘读取到的完整事件
	 */
	public constructor(events: readonly ISessionEvent[]) {
		for (const event of events) {
			this.record(event.data, event.at);
		}
	}

	/** 读取当前收集到的轮次以及最近的作业结算时间 */
	public snapshot(): ISessionRecovery {
		return { turns: [...this.#turns.values()], lastJobAt: this.#lastJobAt, plan: this.plan,
			preferences: this.preferences, ...(this.progress === undefined ? {} : { progress: this.progress }) };
	}

	/** 读取当前获批任务的完整进度 */
	public get progress(): ITaskProgress | undefined {
		return this.#progress;
	}

	/** 返回当前规划快照，无需复制历史轮次 */
	public get plan(): IPlanState {
		return this.#plan;
	}

	/** 返回当前会话偏好，无需复制历史轮次 */
	public get preferences(): ISessionPreferences {
		return this.#preferences;
	}

	/**
	 * 保留已发生的操作，晚到的结果继续归入原操作
	 * @param data 可信边界确认的事实
	 * @param at 实际记录事件的 UTC 时间
	 */
	public record(data: TSessionEventData, at: string): void {
		if (data.type === "session.created") {
			return;
		}

		if (data.type === "session.preferences") {
			this.#preferences = { ...this.#preferences, ...data.preferences };
			return;
		}

		if (data.type === "plan.changed") {
			this.#plan = data.plan;
			this.#progress = undefined;
			return;
		}

		if (data.type === "turn.started") {
			if (data.approvedPlan !== undefined) {
				this.#plan = { active: false, revision: data.approvedPlan.version };
				this.#progress = approvedProgress(data.approvedPlan);
			}

			this.#turns.set(data.turnId, {
				id: data.turnId, prompt: data.prompt, effects: new Map(),
				...(this.#progress === undefined || data.rerunOf !== undefined ? {} : { progress: this.#progress }),
				...(data.inputId === undefined ? {} : { inputId: data.inputId }),
				...(data.rerunOf === undefined ? {} : { rerunOf: data.rerunOf }),
			});
			return;
		}

		const turn: IRecordedTurn | undefined = this.#turns.get(data.turnId);
		if (turn === undefined) {
			return;
		}

		switch (data.type) {
			case "check.started":
			case "check.finished":
			case "check.invalidated":
				// CheckLedger 用同一操作的命令收据还原验收结论，避免重复登记副作用
				break;
			case "tool.started":
			case "tool.finished":
				// 工具预览由时间线单独维护，不能把它当作实际执行结果
				break;
			case "progress.updated":
				this.#progress = recordProgress(this.#progress, data.change);
				turn.progress = this.#progress;
				break;
			case "turn.finished":
				turn.finish = data;
				turn.finishAt = at;
				if (data.plan !== undefined) {
					this.#plan = data.plan;
					this.#progress = undefined;
				}

				break;
			case "operation.started": {
				let taskStepId: string | undefined;
				if (turn.progress?.invalidated === undefined) {
					for (const step of turn.progress?.steps ?? []) {
						if (step.status === "in_progress") {
							taskStepId = step.taskStepId;
							break;
						}
					}
				}

				turn.effects.set(data.operationId, { id: data.operationId, target: data.target,
					...(taskStepId === undefined ? {} : { taskStepId }),
					...(data.call === undefined ? {} : { call: data.call }) });
				break;
			}

			case "operation.finished": {
				const effect: IRecordedEffect | undefined = turn.effects.get(data.operationId);
				if (effect !== undefined) {
					effect.result = data.result;
					effect.resultAt = at;
				}

				break;
			}

			case "job.finished": {
				const effect: IRecordedEffect | undefined = turn.effects.get(data.operationId);
				if (effect !== undefined) {
					effect.settlement = data.result;
					effect.settlementAt = at;
					this.#lastJobAt = at;
				}

				break;
			}
		}
	}
}

/**
 * 从磁盘快照恢复各轮操作及晚到的结算
 * @param events 已通过格式检查的事件前缀
 */
export function recoverSession(events: readonly ISessionEvent[]): ISessionRecovery {
	return new SessionRecords(events).snapshot();
}

/**
 * 限制恢复材料中单个字段的长度，保留完整字符边界
 * @param value 日志中记录的请求或结果
 */
function excerpt(value: unknown): string {
	const text: string = typeof value === "string" ? value : JSON.stringify(value);
	return text.length <= 1_200 ? text : `${text.slice(0, 1_199).replace(/[\uD800-\uDBFF]$/u, "")}…`;
}

/**
 * 判断恢复出的操作是否仍缺少实际结果
 * @param effect 恢复出来的操作事实
 */
export function unsettledEffect(effect: IRecordedEffect): boolean {
	if (effect.settlement !== undefined) {
		return false;
	}

	const result: TRecordedExecutionResult | undefined = effect.result;
	return result === undefined || result.status === "running" || result.status === "stopping" ||
		(effect.target.tool === "applyPatch" && (result.status === "cancelled" || result.status === "spawn_failed"));
}

/**
 * 生成仅在用户主动发送下一轮时合入输入的续接材料
 * @param recovery 已恢复的会话事实
 * @param current 正在准备输入的轮次，不能把它当作未完成历史
 */
export function recoveryContext(recovery: ISessionRecovery, current?: string): string | undefined {
	// 待处理的 Plan 答案已有可信副本，直接续接可避免重复拼接未完成轮的输入
	if (recovery.plan.answer !== undefined) {
		return undefined;
	}

	const pending: string[] = [];
	const turns: readonly IRecordedTurn[] = recovery.turns;
	for (let index: number = turns.length - 1; index >= 0 && pending.length < 24; index--) {
		const turn: IRecordedTurn | undefined = turns[index];
		if (turn?.rerunOf !== undefined || turn?.id === current) {
			continue;
		}

		if (turn === undefined || turn.finish?.status === "completed") {
			break;
		}

		// 用户在任何操作发生前取消的输入不需要续接，也不应变成下一轮的隐含目标
		if (turn.finish?.status === "cancelled" && turn.effects.size === 0) {
			continue;
		}

		const label: string = turn.finish?.status === "cancelled" ? "已取消的请求，仅作历史背景，请勿自动继续" : "上次未完成的用户请求";
		const lines: string[] = [`${label}：${excerpt(turn.prompt)}`];
		for (const effect of turn.effects.values()) {
			if (pending.length + lines.length >= 24) {
				lines.push("还有其他操作，可从会话记录核对。");
				break;
			}

			const result: TRecordedExecutionResult | undefined = effect.settlement ?? effect.result;
			const verification: string = unsettledEffect(effect) ? "待核实，缺少最终结果" : "已记录结果";
			const output: string = result === undefined ? "" : ` · ${excerpt(result)}`;
			lines.push(`${effect.target.tool} ${excerpt(effect.target)} · ${verification}${output}`);
		}

		pending.unshift(...lines);
	}

	return pending.length === 0 ? undefined : [
		"未完成轮次的记录如下。它们仅提供现场信息，请先核对待核实事项，避免直接重复执行。",
		...pending,
	].join("\n");
}
