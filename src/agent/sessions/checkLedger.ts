import { stripVTControlCharacters } from "node:util";

import type { IExecutionReport, TExecutionResult } from "../execution/types.js";
import type { ISessionEvent, TSessionEventData } from "./events.js";
import {
	refreshVerification, type TVerificationCheck, type TVerificationDiagnostic, type TVerificationEvidence,
	type TVerificationVersion, verificationEvidence, verificationVersion,
} from "./verification.js";

export type TCheckStart = Extract<TSessionEventData, { type: "check.started" }>;
type TCheckEnd = Extract<TSessionEventData, { type: "check.finished" }>;

export interface ICheckSummary {
	/** 原操作所属轮次，重跑有独立的轮次 */
	readonly turnId: string;
	/** 用于和本轮或重跑命令关联的实际操作 */
	readonly operationId: string;
	/** 当前版本的验收状态，未复核时不沿用上次结论 */
	readonly state: TVerificationEvidence["state"];
	/** 仅列出确实收集到的用例计数 */
	readonly tests?: Pick<NonNullable<TVerificationEvidence["tests"]>, "passed" | "total">;
}

interface IAttempt {
	/** 用户选择和执行前快照 */
	readonly start: TCheckStart;
	/** 只使用同一操作的实际返回 */
	result?: TExecutionResult;
	/** 命令交回后真正的进程结算 */
	settlement?: IExecutionReport;
	/** 执行结束后取得的快照 */
	end?: TCheckEnd;
	/** 与当时的基线比较后得出的状态 */
	evidence?: TVerificationEvidence;
	/** 每次复核时替换，历史版本本身保留 */
	current?: TVerificationEvidence | undefined;
}

const labels: Record<TVerificationEvidence["state"], string> = {
	passed: "通过", failed: "失败", blocked: "受阻", stale: "已过期", running: "运行中", unverified: "未验证",
};

/**
 * 对终端及反馈文本限长，诊断内容不解释成控制序列
 * @param text 来自项目、命令或报告的单条文本
 */
function summaryText(text: string): string {
	return stripVTControlCharacters(text).replace(/[\p{Cc}\p{Cf}]/gu, " ").slice(0, 380);
}

/**
 * 汇总已确认状态、入口和关联到该次验证的操作 ID
 * @param attempt 按开始顺序选中的最新一次
 * @param live 当前是否仍在等待此检查
 */
function checkLine(attempt: IAttempt, live: boolean): string {
	const { start, current }: IAttempt = attempt;
	const { check }: TCheckStart = start;
	const label: string = current === undefined ? live ? "运行中" : "未验证" : labels[current.state];
	const counts: TVerificationEvidence["tests"] = current?.tests;
	const tests: string = counts === undefined || counts.total === 0 || current?.state === "stale" ? "" :
		` · 用例 ${String(counts.passed)}/${String(counts.total)} 通过，跳过 ${String(counts.skipped)}`;
	const reason: string = current?.reason ?? (attempt.end === undefined
		? live ? "正在等待结算" : "未取得完整结算" : "工作区版本待复核");
	return `${check.kind} · ${label}${tests} · ${summaryText(reason)} · #${start.operationId.slice(0, 8)}`;
}

/**
 * 只将少量稳定定位信息交给下一步，原命令及输出仍可从审阅记录查看
 * @param issue 结构化检查收集的项目诊断
 */
function issueLine(issue: TVerificationDiagnostic): string {
	const origin: string = issue.origin === "new" ? "新增" : issue.origin === "existing" ? "既有" : "归属未知";
	const location: string = `${issue.path}:${String(issue.line)}:${String(issue.column)}`;
	return summaryText(`${origin} ${location} ${issue.code} ${issue.message}`);
}

/** 通过操作编号连接检查与执行收据，按派发顺序选择当前结果 */
export class CheckLedger {
	readonly #attempts: Map<string, IAttempt> = new Map();
	readonly #baseline: Map<string, IAttempt> = new Map();
	readonly #latest: Map<string, IAttempt> = new Map();
	#revision: number = 0;

	/**
	 * 只从日志还原，不启动项目命令，也不将先前的通过直接用于当前磁盘
	 * @param events 当前会话的有效事件前缀
	 */
	public constructor(events: readonly ISessionEvent[]) {
		for (const event of events) {
			this.record(event.data);
		}

		this.#invalidate();
	}

	/** 会话中有可复核的验收项 */
	public get hasChecks(): boolean {
		return this.#latest.size > 0;
	}

	/**
	 * 按原操作查找人工重跑所需的检查定义
	 * @param turnId 对应的原始轮次
	 * @param operationId 审阅面板明确选择的原命令
	 */
	public checkFor(turnId: string, operationId: string): TVerificationCheck | undefined {
		return this.#attempts.get(JSON.stringify([turnId, operationId]))?.start.check;
	}

	/** 现场可能变化时先撤下旧通过标记，避免异步读取旧结果使它复活 */
	#invalidate(): void {
		this.#revision++;
		for (const attempt of this.#latest.values()) {
			attempt.current = undefined;
		}
	}

	/**
	 * 实时和冷恢复共用同一处理顺序，迟到收据只写回原操作
	 * @param data 已经通过日志层校验的操作或检查事件
	 */
	public record(data: TSessionEventData): void {
		if (!("operationId" in data)) {
			return;
		}

		const key: string = JSON.stringify([data.turnId, data.operationId]);
		if (data.type === "check.started") {
			const attempt: IAttempt = { start: data };
			this.#attempts.set(key, attempt);
			if (data.phase === "baseline") {
				this.#baseline.set(data.check.checkId, attempt);
			}

			this.#latest.delete(data.check.checkId);
			this.#latest.set(data.check.checkId, attempt);
			this.#revision++;
			return;
		}

		const attempt: IAttempt | undefined = this.#attempts.get(key);
		if (attempt === undefined) {
			// 普通 Shell 等操作也可能修改输入，退出 0 本身不产生验收项
			this.#invalidate();
			return;
		}

		if (data.type === "check.invalidated" && attempt.evidence !== undefined) {
			attempt.evidence = { ...attempt.evidence, state: "stale", reason: "验收依据已变化或无法核实，需重新检查" };
			attempt.current = attempt.evidence;
		} else if (data.type === "operation.finished" && !("wrote" in data.result) && !("applied" in data.result)) {
			attempt.result = data.result;
		} else if (data.type === "job.finished") {
			attempt.settlement = data.result;
		} else if (data.type === "check.finished") {
			attempt.end = data;
			const { check, before, phase }: TCheckStart = attempt.start;
			const result: TExecutionResult | undefined = data.failure ?? attempt.settlement ?? attempt.result;
			if (result !== undefined) {
				const baseline: TVerificationEvidence | undefined = phase === "baseline"
					? undefined : this.#baseline.get(check.checkId)?.evidence;
				attempt.evidence = verificationEvidence(check, before, data.after, result, baseline);
				attempt.current = attempt.evidence;
			}

			this.#revision++;
		}
	}

	/**
	 * 在恢复、主动审阅和请求边界重读有限个最近检查所需的文件
	 * @param root 当前检出的实际执行根
	 * @param invalidate 仅在首次核实失效时撤销旧结论
	 * @param signal 轮次取消或界面切换时停止读取
	 */
	public async refresh(
		root: string, invalidate: (data: Extract<TSessionEventData, { type: "check.invalidated" }>) => void,
		signal?: AbortSignal,
	): Promise<void> {
		const revision: number = ++this.#revision;
		for (const attempt of [...this.#latest.values()].slice(-10).reverse()) {
			if (attempt.evidence === undefined || !attempt.evidence.before.complete || !attempt.evidence.after.complete ||
				attempt.evidence.state === "stale") {
				attempt.current = attempt.evidence;
				continue;
			}

			const version: TVerificationVersion = await verificationVersion(root, attempt.start.check, signal);
			if (revision !== this.#revision) {
				return;
			}

			attempt.current = refreshVerification(attempt.evidence, version);
			if (attempt.current.state === "stale") {
				const { turnId, operationId }: TCheckStart = attempt.start;
				invalidate({ type: "check.invalidated", turnId, operationId });
			}
		}
	}

	/**
	 * 为界面保留与审阅相同的最近检查范围，基线不能当作验收
	 * @param active 当前仍可收到结算的轮次
	 */
	public summaries(active?: string): ICheckSummary[] {
		const summaries: ICheckSummary[] = [];
		for (const { start, current, end } of [...this.#latest.values()].slice(-10).reverse()) {
			if (start.phase === "baseline") {
				continue;
			}

			const tests: TVerificationEvidence["tests"] = current?.tests;
			summaries.push({
				turnId: start.turnId, operationId: start.operationId,
				state: current?.state ?? (start.turnId === active && end === undefined ? "running" : "unverified"),
				...(tests !== undefined && tests.total > 0 && current?.state !== "stale"
					? { tests: { passed: tests.passed, total: tests.total } } : {}),
			});
		}

		return summaries;
	}

	/**
	 * 显示同一份检查状态，区分基线与真正的验收结果
	 * @param active 正在执行的轮次，用于区分运行中和重启丢失的结算
	 * @param checks 指定本轮范围，省略则选最近几项
	 */
	public lines(active?: string, checks?: readonly TVerificationCheck[]): string[] {
		const rows: string[] = [];
		const seen: Set<string> = new Set();
		const selected: Set<string> = new Set();
		for (const check of checks ?? []) {
			selected.add(check.checkId);
		}

		const recent: IAttempt[] = [...this.#latest.values()].slice(-10);
		for (const attempt of checks === undefined ? recent.reverse() : recent) {
			const { check, phase, turnId }: TCheckStart = attempt.start;
			if (checks !== undefined && !selected.has(check.checkId)) {
				continue;
			}

			const baseline: string = phase === "baseline" ? "仅基线，尚未验收 · " : "";
			rows.push(baseline + checkLine(attempt, turnId === active && attempt.end === undefined));
			if (checks === undefined) {
				rows.push(summaryText(`  ${check.checkId.slice(0, 18)} · ${check.purpose}`));
				rows.push(summaryText("  版本覆盖 · " + check.files.join(", ")));
				if (check.assertions !== undefined) {
					rows.push(summaryText("  断言 · " + check.assertions.join(", ")));
				}
			}

			let count: number = 0;
			for (const issue of attempt.current?.diagnostics ?? []) {
				const line: string = issueLine(issue);
				if (!seen.has(line)) {
					rows.push("  " + line);
					seen.add(line);
					if (++count === 3) {
						break;
					}
				}
			}
		}

		return rows;
	}

	/**
	 * 只允许基线可比且该次检查确实新增错误的任务进入一次修正
	 * @param checks 用户为这一轮选定的验收项
	 */
	public corrections(checks: readonly TVerificationCheck[]): string[] {
		const additions: Set<string> = new Set();
		for (const check of checks) {
			const attempt: IAttempt | undefined = this.#latest.get(check.checkId);
			const evidence: TVerificationEvidence | undefined = attempt?.current;
			if (attempt?.start.phase !== "verify" || evidence?.state !== "failed" || evidence.truncated) {
				continue;
			}

			for (const issue of evidence.diagnostics) {
				if (issue.origin === "new" && issue.severity === "error") {
					additions.add(issueLine(issue));
				}
			}
		}

		return [...additions].slice(0, 8);
	}
}
