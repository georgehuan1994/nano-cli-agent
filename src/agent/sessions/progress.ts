import { createHash, type Hash } from "node:crypto";

import { z } from "zod";

import type { ExecutionSession } from "../execution/session.js";
import type { TReadFileResult } from "../execution/types.js";
import type { ICallReference } from "../modelRequests.js";
import type { IPlanProposal } from "./plan.js";
import type { ISessionWorkspace } from "./workspace.js";

export interface IProgressUpdate {
	/** 当前会话中唯一的批准版本 */
	readonly taskId: string;
	/** 实施步骤编号，与模型请求的 stepId 无关 */
	readonly taskStepId: string;
	/** 回到 pending 会同时撤销依赖此项的后续步骤 */
	readonly status: "pending" | "in_progress" | "blocked" | "completed";
	/** 说明阻塞或撤销原因 */
	readonly reason?: string | undefined;
	/** 继续时首先需要处理的事项 */
	readonly next?: string | undefined;
	/** 相对于执行根的相关文件 */
	readonly files?: readonly string[] | undefined;
}

export type TProgressChange = {
	/** 通过运行时校验的实施报告 */
	readonly kind: "report";
	/** 提交报告的模型调用 */
	readonly call: ICallReference;
	/** 模型传入的进度字段 */
	readonly update: IProgressUpdate;
	/** 运行时自行计算的相关文本摘要 */
	readonly digest?: string | undefined;
} | {
	/** 运行时发现工作区或内容变化 */
	readonly kind: "recheck";
	/** 需重新核对的批准版本 */
	readonly taskId: string;
	/** 需要重新核对的最早步骤，省略时整个批准版本失效 */
	readonly taskStepId?: string | undefined;
};

interface ITaskStep extends IProgressUpdate {
	/** 提案中获批的原始步骤 */
	readonly title: string;
	/** 必须先完成的实施步骤编号 */
	readonly dependsOn: readonly string[];
	/** 步骤完成时相关文件的文本摘要，读取不完整时省略 */
	readonly digest?: string | undefined;
}

interface ITaskCheck {
	/** 批准版本内稳定的验收编号 */
	readonly checkId: string;
	/** 提案明确的预期结果 */
	readonly expected: string;
	/** 只能由独立验证证据推进 */
	readonly status: "unverified";
}

export interface ITaskProgress {
	/** 绑定批准版本，不能由进度工具更改 */
	readonly taskId: string;
	/** 用户批准的提案版本 */
	readonly version: number;
	/** 该版本的原始目标 */
	readonly goal: string;
	/** 该版本获批时的工作区身份 */
	readonly workspace: ISessionWorkspace;
	/** 按提案顺序派生的实施步骤 */
	readonly steps: readonly ITaskStep[];
	/** 独立于实施步骤和命令状态的验收项 */
	readonly checks: readonly ITaskCheck[];
	/** 工作区变化或重新规划后只保留上次执行结果 */
	readonly invalidated?: string;
}

const description: z.ZodString = z.string().trim().min(1).max(512);
const file: z.ZodString = description.regex(/^(?![/\\])(?!.*(?:^|[/\\])(?:\.\.|\.git)(?:[/\\]|$))[^:\p{Cc}]+$/iu);
export const progressUpdateSchema: z.ZodType<IProgressUpdate> = z.strictObject({
	taskId: z.string().regex(/^plan-[1-9]\d*$/u), taskStepId: z.string().regex(/^S[1-9]\d*$/u),
	status: z.enum(["pending", "in_progress", "blocked", "completed"]),
	reason: description.optional(), next: description.optional(), files: z.array(file).max(8).optional(),
});

/**
 * 按已批准的顺序建立单向依赖，模型不能写入依赖、验收或目标
 * @param plan 已复核执行根和 Git 身份的提案
 */
export function approvedProgress(plan: IPlanProposal): ITaskProgress {
	const taskId: string = "plan-" + String(plan.version);
	const steps: ITaskStep[] = [];
	const checks: ITaskCheck[] = [];
	for (const [index, title] of plan.steps.entries()) {
		steps.push({ taskId, taskStepId: "S" + String(index + 1), title, status: "pending",
			dependsOn: index > 0 ? ["S" + String(index)] : [] });
	}

	for (const [index, expected] of plan.acceptance.entries()) {
		checks.push({ checkId: "C" + String(index + 1), expected, status: "unverified" });
	}

	return { taskId, version: plan.version, workspace: plan.workspace, goal: plan.goal, steps, checks };
}

/**
 * 在实时调用和日志恢复时共用相同的版本与依赖约束
 * @param task 最近的获批任务，重新规划后不可再更新
 * @param update 已校验格式的步骤报告
 * @param digest 运行时自行核对的文件摘要
 */
export function applyProgress(
	task: ITaskProgress | undefined, update: IProgressUpdate, digest?: string,
): ITaskProgress | string {
	if (task === undefined || task.invalidated !== undefined || task.taskId !== update.taskId) {
		return "批准版本已失效，请使用当前任务。";
	}

	if (update.status === "blocked" && update.reason === undefined) {
		return "阻塞时请提供 reason。";
	}

	const steps: ITaskStep[] = [...task.steps];
	for (const [index, step] of steps.entries()) {
		if (step.taskStepId !== update.taskStepId) {
			continue;
		}

		if (index > 0 && steps[index - 1]?.status !== "completed") {
			return "尚未完成前置步骤 " + step.dependsOn.join(", ") + "。";
		}

		steps[index] = { ...step, status: update.status, reason: update.reason, next: update.next,
			files: update.files ?? step.files, digest };
		if (step.status === "completed" && update.status !== "completed") {
			// 撤销前置条件时保留旧操作，后继步骤需重新核实
			for (const [position, item] of steps.entries()) {
				if (position > index) {
					steps[position] = { ...item, status: "pending", reason: undefined, next: undefined, digest: undefined };
				}
			}
		}

		return { ...task, steps };
	}

	return "当前任务没有此实施步骤。";
}

/**
 * 将已确认的事实归入任务，拒绝不属于当前批准版本的日志
 * @param task 此事件之前的进度
 * @param change 已持久化的工具报告或恢复时的复核结果
 */
export function recordProgress(task: ITaskProgress | undefined, change: TProgressChange): ITaskProgress {
	if (change.kind === "recheck" && (task === undefined || task.invalidated !== undefined ||
		task.taskId !== change.taskId)) {
		throw new Error("工作区复核引用了无效的批准版本。");
	}

	if (change.kind === "recheck" && change.taskStepId === undefined && task !== undefined) {
		return { ...task, invalidated: "工作区或 Git 现场已变化，请重新审阅计划" };
	}

	const next: ITaskProgress | string = change.kind === "report"
		? applyProgress(task, change.update, change.digest)
		: applyProgress(task, { taskId: change.taskId, taskStepId: change.taskStepId ?? "",
				status: "blocked", reason: "文件内容已变化或无法复核", next: "重新读取相关文件并核对改动" });
	if (typeof next === "string") {
		throw new Error(next);
	}

	return next;
}

/**
 * 从已核验的文件后端获取有界文本快照，缺失或截断均视为无法复核
 * @param execution 当前轮次持有的只读能力
 * @param files 模型明确关联的相对路径
 * @param signal 轮次取消或活动时间耗尽信号
 */
export async function progressDigest(
	execution: Pick<ExecutionSession, "readFile">, files: readonly string[], signal?: AbortSignal,
): Promise<string | undefined> {
	const hash: Hash = createHash("sha256");
	let remaining: number = 16;
	for (const path of files) {
		let startLine: number | undefined = 1;
		let startColumn: number | undefined;
		// 所有相关文件共用页数上限，长行按后端给出的码点列续读
		while (startLine !== undefined) {
			if (remaining-- === 0) {
				return undefined;
			}

			const result: TReadFileResult = await execution.readFile(
				{ path, startLine, startColumn, maxLines: 2_000 }, { abortSignal: signal },
			);
			signal?.throwIfAborted();
			if (result.status !== "ok") {
				return undefined;
			}

			hash.update(JSON.stringify([result.path, result.lines]));
			startLine = result.nextLine;
			startColumn = result.nextColumn;
		}
	}

	return hash.digest("hex");
}

/**
 * 输出可用于终端单行摘要的有限文本
 * @param text 用户已审阅的步骤或模型汇报的细节
 */
function brief(text: string): string {
	const line: string = text.replace(/\s+/gu, " ");
	return line.length > 80 ? line.slice(0, 79).replace(/[\uD800-\uDBFF]$/u, "") + "…" : line;
}

/**
 * 汇总当前实施状态，明确区分完成步骤和验收结论
 * @param task 当前任务或保留供回看的旧计划
 */
export function progressSummary(task: ITaskProgress): string {
	const lines: string[] = ["计划 v" + String(task.version)];
	let completed: number = 0;
	for (const step of task.steps) {
		if (step.status === "completed") {
			completed++;
			continue;
		}

		const state: string = step.status === "blocked" ? "阻塞" : step.status === "in_progress" ? "进行中" : "待做";
		lines.push(state + " " + step.taskStepId + " " + brief(step.title));
		if (step.reason !== undefined) {
			lines.push(brief(step.reason));
		}

		if (step.next !== undefined) {
			lines.push("下一步 " + brief(step.next));
		}

		break;
	}

	if (task.invalidated !== undefined) {
		lines.splice(1, lines.length, task.invalidated);
	}

	lines.splice(1, 0, "已完成 " + String(completed) + "/" + String(task.steps.length));
	lines.push("未验证 " + String(task.checks.length));
	return lines.join(" · ");
}

/**
 * 将实施事实放在最新用户输入之前，约束变更始终以用户为准
 * @param task 当前任务或已失效的旧版本
 */
export function progressContext(task: ITaskProgress): string {
	const lines: string[] = [progressSummary(task)];
	if (task.invalidated !== undefined) {
		return lines.join("\n");
	}

	lines.push("以下为已批准任务的历史状态。以当前用户输入为准，范围改变时勿沿用冲突步骤或重放操作。",
		"taskId=" + task.taskId + " · " + brief(task.goal));
	for (const step of task.steps) {
		lines.push(step.taskStepId + " " + step.status + " " + brief(step.title) +
			(step.dependsOn.length === 0 ? "" : " · 前置 " + step.dependsOn.join(",")) +
			(step.files === undefined || step.files.length === 0 ? "" : " · 文件 " + brief(step.files.join(", "))));
	}

	for (const check of task.checks) {
		lines.push(check.checkId + " " + check.status + " " + brief(check.expected));
	}

	return lines.join("\n");
}
