import { tool, type ToolCallOptions, type ToolSet } from "ai";

import type { ExecutionSession } from "../execution/session.js";
import {
	applyProgress, type IProgressUpdate, type ITaskProgress, progressDigest, progressSummary, progressUpdateSchema,
} from "../sessions/progress.js";

type TCommitProgress = (update: IProgressUpdate, toolCallId: string, digest?: string) => void;

/**
 * 为已批准任务建立顺序执行的进度入口，预检时只提供声明
 * @param current 从运行时读取同批上一条调用提交后的最新进度
 * @param execution 使用已有文件后端核对相关文本
 * @param commit 将汇报与实际调用编号一起同步持久化
 */
export function createProgressTools(
	current: () => ITaskProgress | undefined, execution: ExecutionSession, commit?: TCommitProgress,
): ToolSet | undefined {
	const initial: ITaskProgress | undefined = current();
	if (initial === undefined || initial.invalidated !== undefined) {
		return undefined;
	}

	/**
	 * 仅接受属于本轮获批版本且前置步骤均已完成的报告
	 * @param update 模型提供的步骤状态与后续安排
	 * @param options SDK 的调用编号及取消信号
	 */
	async function report(update: IProgressUpdate, options: ToolCallOptions): Promise<unknown> {
		if (commit === undefined || update.taskId !== initial?.taskId) {
			return { status: "denied", message: "当前批准版本不可更新。" };
		}

		const task: ITaskProgress | undefined = current();
		const next: ITaskProgress | string = applyProgress(task, update);
		if (typeof next === "string") {
			return { status: "invalid_input", message: next };
		}

		let digest: string | undefined;
		for (const step of next.steps) {
			if (step.taskStepId === update.taskStepId && step.status === "completed" &&
				step.files !== undefined && step.files.length > 0) {
				digest = await progressDigest(execution, step.files, options.abortSignal);
			}
		}

		options.abortSignal?.throwIfAborted();
		if (current() !== task) {
			return { status: "denied", message: "进度已变化，请重新核对。" };
		}

		commit(update, options.toolCallId, digest);
		return { status: "accepted", summary: progressSummary(next) };
	}

	return { updateProgress: tool({
		description: "汇报当前 taskId 的一个 taskStepId。blocked 需 reason，next 记录下一步，files 为执行根相对路径。" +
			"pending 撤销本步和后续步骤，completed 仅代表步骤完成，不会使验收通过。",
		inputSchema: progressUpdateSchema, execute: report,
	}) };
}
