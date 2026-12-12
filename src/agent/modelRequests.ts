import { setTimeout as delay } from "node:timers/promises";

import type { FinishReason, LanguageModelUsage } from "ai";

import type { TurnBudget } from "./turnBudget.js";

export type TRequestKind = "model" | "summary" | "search" | "search-http";

export interface ICallReference {
	/** 本轮逻辑采样编号，重试时保持不变 */
	readonly stepId: number;
	/** 实际发起请求的编号 */
	readonly attemptId: number;
	/** 工具在模型声明批次中的序号，从零开始 */
	readonly index: number;
	/** 网关生成的调用标识 */
	readonly toolCallId: string;
}

export interface ICallSummary {
	/** 网关生成的调用标识 */
	readonly toolCallId: string;
	/** 工具在目录中的名称 */
	readonly toolName: string;
	/** 工具调用是否已交回结果，作业最终退出另行结算 */
	outcome?: "returned" | "error" | undefined;
}

export interface IRequestAttempt {
	/** 同一逻辑请求的两次发送共享一个编号 */
	readonly stepId: number;
	/** 包含直接搜索 HTTP 在内的发送顺序 */
	readonly attemptId: number;
	/** 区分主模型、摘要、模型搜索和直接搜索 */
	readonly kind: TRequestKind;
	/** 收到的响应码，连接失败时没有此字段 */
	httpStatus?: number | undefined;
	/** 请求发出到收到响应头或连接失败的毫秒数 */
	waitMs: number;
	/** 从模型返回的结束原因，未正常接收时保留未知 */
	finishReason?: FinishReason | undefined;
	/** 网关报告的输入 token，缺失时不按零计 */
	inputTokens?: number | undefined;
	/** 网关报告的输出 token */
	outputTokens?: number | undefined;
	/** 网关报告的总 token */
	totalTokens?: number | undefined;
	/** 完整批次中按声明顺序排列的本地调用，不记录参数 */
	calls?: ICallSummary[] | undefined;
}

const retryableStatus: ReadonlySet<number> = new Set([429, 500, 502, 503, 504]);

/** 在真正发出网络请求时统一记账，避免 SDK 的隐式重试漏计 */
export class ModelRequests {
	/** 本轮实际发送记录，供成功和失败终态共同保存 */
	public readonly attempts: IRequestAttempt[] = [];
	readonly #budget: TurnBudget | undefined;
	#step: number = 0;
	#model: IRequestAttempt | undefined;

	/**
	 * 绑定模型和附加请求共用的轮次预算
	 * @param budget 交互入口的时间和次数限制
	 */
	public constructor(budget?: TurnBudget) {
		this.#budget = budget;
	}

	/**
	 * 生成指定用途的 SDK 发送入口
	 * @param kind 本次请求的用途
	 */
	public sender(kind: TRequestKind): typeof fetch {
		/**
		 * 只在响应正文交给 SDK 前处理暂时故障，流中断时不会重复派发
		 * @param input 网关地址或经过兼容转换的完整请求
		 * @param init SDK 生成的请求参数
		 */
		const send: typeof fetch = async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
			const options: RequestInit = { ...init, redirect: "error" };
			const signal: AbortSignal | undefined = init?.signal ?? (input instanceof Request ? input.signal : undefined);
			const stepId: number = ++this.#step;
			for (let retry: number = 0; ; retry++) {
				signal?.throwIfAborted();
				const first: boolean = retry === 0 && (kind === "model" || kind === "summary");
				// SDK 的 JSON 字符串可直接重发，只有兼容适配器构造的 Request 需要预留正文
				const outgoing: Parameters<typeof fetch>[0] = first && input instanceof Request ? input.clone() : input;
				if (kind === "search-http") {
					this.#budget?.checkActivity();
				} else {
					this.#budget?.consumeRequest();
				}

				const attempt: IRequestAttempt = { stepId, attemptId: this.attempts.length + 1, kind, waitMs: 0 };
				this.attempts.push(attempt);
				if (kind === "model") {
					this.#model = attempt;
				}

				const started: number = performance.now();
				let response: Response | undefined;
				try {
					response = await fetch(outgoing, options);
					attempt.httpStatus = response.status;
				} catch (error) {
					// fetch 只在建立连接失败时允许重试，取消和非网络异常原样传播
					if (!first || !(error instanceof TypeError) || signal?.aborted === true) {
						throw error;
					}
				} finally {
					attempt.waitMs = Math.round(performance.now() - started);
				}

				if (response !== undefined) {
					if (!first || !retryableStatus.has(response.status)) {
						return response;
					}

					await response.body?.cancel();
				}

				this.#budget?.checkRequest();
				await delay(250, undefined, { signal });
			}
		};

		return send;
	}

	/**
	 * 补充 SDK 已完整解码的结束原因和用量
	 * @param kind 完成的模型请求类型
	 * @param reason 模型协议映射后的结束原因
	 * @param usage 本次网关报告的用量
	 */
	public complete(kind: TRequestKind, reason: FinishReason, usage: LanguageModelUsage): void {
		for (let index: number = this.attempts.length - 1; index >= 0; index--) {
			const attempt: IRequestAttempt | undefined = this.attempts[index];
			if (attempt?.kind === kind && attempt.finishReason === undefined) {
				attempt.finishReason = reason;
				attempt.inputTokens = usage.inputTokens;
				attempt.outputTokens = usage.outputTokens;
				attempt.totalTokens = usage.totalTokens;
				return;
			}
		}
	}

	/**
	 * 在第一项工具可能执行前登记已校验的调用顺序
	 * @param calls SDK 解析出的本地工具调用
	 */
	public register(calls: readonly ICallSummary[]): void {
		if (this.#model !== undefined && calls.length > 0) {
			const summaries: ICallSummary[] = [];
			for (const call of calls) {
				summaries.push({ toolName: call.toolName, toolCallId: call.toolCallId });
			}

			this.#model.calls = summaries;
		}
	}

	/**
	 * 将当前批次的操作或工具结果关联到原采样
	 * @param toolCallId 执行边界接到的网关调用标识
	 * @param outcome 调用交回的状态，记录执行意图时省略
	 */
	public reference(toolCallId: string, outcome?: ICallSummary["outcome"]): ICallReference | undefined {
		const attempt: IRequestAttempt | undefined = this.#model;
		if (attempt?.calls !== undefined) {
			for (const [index, call] of attempt.calls.entries()) {
				if (call.toolCallId === toolCallId) {
					if (outcome !== undefined) {
						call.outcome = outcome;
					}

					return { stepId: attempt.stepId, attemptId: attempt.attemptId, index, toolCallId };
				}
			}
		}

		return undefined;
	}
}
