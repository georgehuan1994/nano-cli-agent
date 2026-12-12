export const TURN_REQUEST_LIMIT: number = 30;
export const TURN_ACTIVE_LIMIT_MS: number = 15 * 60 * 1_000;

export type TTurnBudgetReason = "request_limit" | "activity_limit";

export interface ITurnBudgetSnapshot {
	/** 主模型、摘要和模型搜索的实际发送次数，含重试 */
	readonly requests: number;
	/** 审批等待以外的活动毫秒数 */
	readonly activeMs: number;
	/** 等待一项或多项人工审批的毫秒数 */
	readonly approvalWaitMs: number;
	/** 预算耗尽时触发停止的限制 */
	readonly reason?: TTurnBudgetReason | undefined;
}

type TScheduleDeadline = (onDeadline: () => void, delayMs: number) => () => void;

interface ITurnBudgetOptions {
	/** 整轮允许发出的模型请求总数 */
	readonly maxRequests?: number;
	/** 一轮可活动的毫秒数，不含人工审批等待 */
	readonly maxActiveMs?: number;
	/** 单调计时函数，测试可用假时钟 */
	readonly now?: () => number;
	/** 创建一个可清除的到期计时器 */
	readonly schedule?: TScheduleDeadline;
}

/**
 * 创建预算到期计时器，轮次结束时可清除
 * @param onDeadline 预算到期后的回调
 * @param delayMs 距离到期的毫秒数
 */
function scheduleDeadline(onDeadline: () => void, delayMs: number): () => void {
	const timer: NodeJS.Timeout = setTimeout(onDeadline, delayMs).unref();
	/** 清除尚未到期的计时器 */
	function cancel(): void {
		clearTimeout(timer);
	}

	return cancel;
}

/** 以单调时钟记录轮次运行和审批等待 */
function monotonicNow(): number {
	return performance.now();
}

/** 标识轮次预算停止，供运行时持久化原因并保留续接入口 */
export class TurnBudgetError extends Error {
	/** 首个达到的预算限制 */
	public readonly reason: TTurnBudgetReason;

	/**
	 * 给出预算限制和可续接的用户提示
	 * @param reason 达到的限制
	 * @param limit 限制值，请求数或毫秒数
	 */
	public constructor(reason: TTurnBudgetReason, limit: number) {
		const description: string = reason === "request_limit" ? `${String(limit)} 次模型请求`
			: `${String(limit / 60_000)} 分钟活动时间`;
		super(`本轮已达到 ${description}的上限。发送新消息可继续。`);
		this.reason = reason;
	}
}

/** 跟踪模型请求和可暂停的活动时间，单独中止当前轮次 */
export class TurnBudget {
	readonly #controller: AbortController = new AbortController();
	readonly #maxRequests: number;
	readonly #maxActiveMs: number;
	readonly #now: () => number;
	readonly #schedule: TScheduleDeadline;
	#requests: number = 0;
	#activeMs: number = 0;
	#approvalWaitMs: number = 0;
	#pauses: number = 0;
	#intervalStart: number;
	#cancelDeadline: (() => void) | undefined;
	#reason: TTurnBudgetReason | undefined;
	#final: ITurnBudgetSnapshot | undefined;

	/**
	 * 开始计时并设置默认轮次预算
	 * @param options 默认限制和计时依赖的可选覆盖值
	 */
	public constructor(options: ITurnBudgetOptions = {}) {
		this.#maxRequests = options.maxRequests ?? TURN_REQUEST_LIMIT;
		this.#maxActiveMs = options.maxActiveMs ?? TURN_ACTIVE_LIMIT_MS;
		this.#now = options.now ?? monotonicNow;
		this.#schedule = options.schedule ?? scheduleDeadline;
		this.#intervalStart = this.#now();
		this.#armDeadline();
	}

	/** 活动时间或请求次数耗尽时中止本轮的在途操作 */
	public get signal(): AbortSignal {
		return this.#controller.signal;
	}

	/** 在临近请求次数或活动时间上限时提示模型收尾，包含即将发出的这次请求 */
	public closingHint(): string | undefined {
		const remaining: number = this.#maxRequests - this.#requests;
		const lowTime: boolean = this.#maxActiveMs - this.snapshot().activeMs <= 60_000;
		if (remaining > 3 && !lowTime) {
			return undefined;
		}

		const time: string = lowTime ? " At most one active minute remains." : "";
		return `Model requests remaining including this one: ${String(remaining)}.${time} ` +
			"Prioritize finishing and report any unverified items. If this is the last request, give your final answer.";
	}

	/** 读取当前统计，审批等待时间不计入活动时间 */
	public snapshot(): ITurnBudgetSnapshot {
		if (this.#final !== undefined) {
			return this.#final;
		}

		const elapsed: number = this.#now() - this.#intervalStart;
		return {
			requests: this.#requests,
			activeMs: Math.floor(this.#activeMs + (this.#pauses === 0 ? elapsed : 0)),
			approvalWaitMs: Math.floor(this.#approvalWaitMs + (this.#pauses === 0 ? 0 : elapsed)),
			...(this.#reason === undefined ? {} : { reason: this.#reason }),
		};
	}

	/** 在等待重试之前检查是否仍有发送额度，不提前扣除 */
	public checkRequest(): void {
		this.checkActivity();
		if (this.#requests >= this.#maxRequests) {
			this.#expire("request_limit", this.#maxRequests);
			this.signal.throwIfAborted();
		}
	}

	/** 在实际交给网络层之前计入一次发送 */
	public consumeRequest(): void {
		this.checkRequest();
		this.#requests++;
	}

	/** 在下一步或结果提交前确认活动时间仍有剩余 */
	public checkActivity(): void {
		this.#checkDeadline();
		this.signal.throwIfAborted();
	}

	/** 暂停活动计时，返回可重复调用的结算函数 */
	public pauseForApproval(): () => void {
		this.checkActivity();
		if (this.#pauses === 0) {
			const now: number = this.#now();
			this.#activeMs += now - this.#intervalStart;
			this.#intervalStart = now;
			this.#cancelDeadline?.();
			this.#cancelDeadline = undefined;
		}

		this.#pauses++;
		let resumed: boolean = false;
		/** 最后一项并行审批结束后恢复活动计时 */
		const resume: () => void = (): void => {
			if (resumed || this.#final !== undefined) {
				return;
			}

			resumed = true;
			this.#pauses--;
			if (this.#pauses === 0) {
				const now: number = this.#now();
				this.#approvalWaitMs += now - this.#intervalStart;
				this.#intervalStart = now;
				this.#armDeadline();
			}
		};

		return resume;
	}

	/** 完成轮次，冻结统计并清理活动计时器 */
	public finish(): ITurnBudgetSnapshot {
		this.#final ??= this.snapshot();
		this.#cancelDeadline?.();
		this.#cancelDeadline = undefined;
		return this.#final;
	}

	/** 安排剩余活动时间内的到期通知 */
	#armDeadline(): void {
		const remaining: number = this.#maxActiveMs - this.#activeMs - (this.#now() - this.#intervalStart);
		if (remaining <= 0) {
			this.#expire("activity_limit", this.#maxActiveMs);
			return;
		}

		this.#cancelDeadline = this.#schedule(this.#onDeadline.bind(this), Math.ceil(remaining));
	}

	/** 计时器提早触发时按原时钟计算剩余时间 */
	#onDeadline(): void {
		this.#cancelDeadline = undefined;
		if (this.#pauses === 0 && this.#final === undefined) {
			this.#armDeadline();
		}
	}

	/** 异步调用间用单调时钟确认超时，避免依赖计时器触发顺序 */
	#checkDeadline(): void {
		if (this.#final === undefined && this.#pauses === 0 &&
			this.#activeMs + this.#now() - this.#intervalStart >= this.#maxActiveMs) {
			this.#expire("activity_limit", this.#maxActiveMs);
		}
	}

	/**
	 * 冻结耗尽原因并通知仅由本轮持有的请求停止
	 * @param reason 达到的预算限制
	 * @param limit 限制值，请求数或毫秒数
	 */
	#expire(reason: TTurnBudgetReason, limit: number): void {
		this.#reason = reason;
		this.finish();
		this.#controller.abort(new TurnBudgetError(reason, limit));
	}
}
