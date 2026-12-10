import type { IExecutionReport } from "../execution/types.js";
import type { TSessionEvent, TSessionEventData } from "./store.js";

type TFinishedTurn = Extract<TSessionEventData, { type: "turn.finished" }>;

export interface IRecordedEffect {
	/** 操作意图横跨启动、结果和作业退出使用的 ID */
	readonly id: string;
	/** 有副作用的执行工具名 */
	readonly tool: string;
	/** 实际执行边界提交的目标和请求 */
	readonly target: unknown;
	/** 本次工具已确认的返回内容，缺失时现场待核实 */
	result?: unknown;
	/** 实际后台作业退出后的结果 */
	settlement?: IExecutionReport;
}

export interface IRecordedTurn {
	/** 保存原始用户输入的稳定轮次 ID */
	readonly id: string;
	/** 当时用户实际发送的文字 */
	readonly prompt: string;
	/** 按意图持久化顺序排列的操作 */
	readonly effects: Map<string, IRecordedEffect>;
	/** 已同步写入的轮次终态 */
	finish?: TFinishedTurn;
}

export interface ISessionRecovery {
	/** 可见会话记录按用户发送顺序排列 */
	readonly turns: readonly IRecordedTurn[];
	/** 最近一条实际作业结算的 ISO 时间 */
	readonly lastJobAt: string | undefined;
}

/**
 * 只读取日志事实，将晚到的工具或作业结果归入它原来所属的轮次
 * @param events 已通过格式检查的事件前缀
 */
export function recoverSession(events: readonly TSessionEvent[]): ISessionRecovery {
	const turns: Map<string, IRecordedTurn> = new Map();
	let lastJobAt: string | undefined;
	for (const event of events) {
		const { data }: TSessionEvent = event;
		if (data.type === "session.created") {
			continue;
		}

		if (data.type === "turn.started") {
			turns.set(data.turnId, { id: data.turnId, prompt: data.prompt, effects: new Map() });
			continue;
		}

		const turn: IRecordedTurn | undefined = turns.get(data.turnId);
		if (turn === undefined) {
			continue;
		}

		switch (data.type) {
			case "turn.finished":
				turn.finish = data;
				break;
			case "operation.started":
				turn.effects.set(data.operationId, { id: data.operationId, tool: data.tool, target: data.target });
				break;
			case "operation.finished": {
				const effect: IRecordedEffect | undefined = turn.effects.get(data.operationId);
				if (effect !== undefined) {
					effect.result = data.result;
				}

				break;
			}

			case "job.finished": {
				const effect: IRecordedEffect | undefined = turn.effects.get(data.operationId);
				if (effect !== undefined) {
					effect.settlement = data.result;
					lastJobAt = event.at;
				}

				break;
			}
		}
	}

	return { turns: [...turns.values()], lastJobAt };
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
	const result: unknown = effect.result;
	if (effect.settlement !== undefined) {
		return false;
	}

	if (!(result instanceof Object) || !("status" in result)) {
		return result === undefined;
	}

	return result.status === "running" || result.status === "stopping" ||
		(effect.tool === "applyPatch" && (result.status === "cancelled" || result.status === "spawn_failed"));
}

/**
 * 生成仅在用户主动发送下一轮时合入输入的续接材料
 * @param recovery 已恢复的会话事实
 */
export function recoveryContext(recovery: ISessionRecovery): string | undefined {
	const pending: string[] = [];
	const turns: readonly IRecordedTurn[] = recovery.turns;
	for (let index: number = turns.length - 1; index >= 0 && pending.length < 24; index--) {
		const turn: IRecordedTurn | undefined = turns[index];
		if (turn === undefined || turn.finish?.status === "completed") {
			break;
		}

		const lines: string[] = [`上次未完成的用户请求：${excerpt(turn.prompt)}`];
		for (const effect of turn.effects.values()) {
			if (pending.length + lines.length >= 24) {
				lines.push("还有其他操作，可从会话记录核对。");
				break;
			}

			const result: unknown = effect.settlement ?? effect.result;
			const verification: string = unsettledEffect(effect) ? "待核实，缺少最终结果" : "已记录结果";
			const output: string = result === undefined ? "" : ` · ${excerpt(result)}`;
			lines.push(`${effect.tool} ${excerpt(effect.target)} · ${verification}${output}`);
		}

		pending.unshift(...lines);
	}

	return pending.length === 0 ? undefined : [
		"从上次退出恢复的记录如下。它们仅提供现场信息，请先核对待核实事项，避免直接重复执行。",
		...pending,
	].join("\n");
}
