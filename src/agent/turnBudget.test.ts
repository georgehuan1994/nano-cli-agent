import assert from "node:assert/strict";
import { test } from "node:test";

import { TurnBudget, TurnBudgetError } from "./turnBudget.js";

interface IDeadline {
	/** 计时器到期的时钟位置 */
	readonly at: number;
	/** 到期通知预算的回调 */
	readonly run: () => void;
}

/** 可同步推进的单调时钟，模拟轮次唯一活动计时器 */
class FakeClock {
	#at: number = 0;
	#deadline: IDeadline | undefined;

	/** 返回单调时钟的当前值 */
	public read(): number {
		return this.#at;
	}

	/**
	 * 登记当前预算的到期通知
	 * @param run 预算到期后执行的回调
	 * @param delayMs 距离到期的毫秒数
	 */
	public schedule(run: () => void, delayMs: number): () => void {
		assert.equal(this.#deadline, undefined);
		const deadline: IDeadline = { at: this.#at + delayMs, run };
		this.#deadline = deadline;
		/** 清除本次登记的通知 */
		const cancel: () => void = (): void => {
			if (this.#deadline === deadline) {
				this.#deadline = undefined;
			}
		};

		return cancel;
	}

	/**
	 * 推进时钟，到期时按计划触发计时器
	 * @param ms 推进毫秒数
	 */
	public advance(ms: number): void {
		const next: number = this.#at + ms;
		const deadline: IDeadline | undefined = this.#deadline;
		if (deadline !== undefined && deadline.at <= next) {
			this.#at = deadline.at;
			this.#deadline = undefined;
			deadline.run();
		}

		this.#at = next;
	}
}

/** 验证第 30 次请求有机会正常完成，额外请求被阻止且新轮次可以继续 */
function stopAtRequestLimit(): void {
	const clock: FakeClock = new FakeClock();
	const budget: TurnBudget = new TurnBudget({ now: clock.read.bind(clock), schedule: clock.schedule.bind(clock) });
	for (let request: number = 0; request < 30; request++) {
		budget.consumeRequest();
	}

	clock.advance(10);
	assert.equal(budget.signal.aborted, false);
	assert.throws(budget.consumeRequest.bind(budget), TurnBudgetError);
	assert.deepEqual(budget.finish(), { requests: 30, activeMs: 10, approvalWaitMs: 0, reason: "request_limit" });
	const followUp: TurnBudget = new TurnBudget({ now: clock.read.bind(clock), schedule: clock.schedule.bind(clock) });
	followUp.consumeRequest();
	assert.deepEqual(followUp.finish(), { requests: 1, activeMs: 0, approvalWaitMs: 0 });
}

/** 验证并行审批等待只计时一次，恢复后到期中止在途操作 */
function pauseForApproval(): void {
	const clock: FakeClock = new FakeClock();
	const budget: TurnBudget = new TurnBudget({ now: clock.read.bind(clock), schedule: clock.schedule.bind(clock) });
	budget.consumeRequest();
	clock.advance(10);
	const first: () => void = budget.pauseForApproval();
	clock.advance(10);
	const second: () => void = budget.pauseForApproval();
	clock.advance(20);
	first();
	first();
	clock.advance(1_000_000);
	assert.equal(budget.signal.aborted, false);
	assert.deepEqual(budget.snapshot(), { requests: 1, activeMs: 10, approvalWaitMs: 1_000_030 });
	second();
	clock.advance(15 * 60 * 1_000 - 11);
	assert.equal(budget.signal.aborted, false);
	clock.advance(1);
	assert.equal(budget.signal.aborted, true);
	assert.throws(budget.checkActivity.bind(budget), TurnBudgetError);
	clock.advance(100);
	assert.deepEqual(budget.finish(), {
		requests: 1, activeMs: 15 * 60 * 1_000, approvalWaitMs: 1_000_030, reason: "activity_limit",
	});
}

void test("TurnBudget 允许 30 次模型请求，下一次触发 request_limit 后可开启续接轮次", stopAtRequestLimit);
void test("TurnBudget 暂停并行审批计时，在 15 分钟活动时间后触发 activity_limit", pauseForApproval);
