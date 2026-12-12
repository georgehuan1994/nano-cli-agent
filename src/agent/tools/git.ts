import { tool, type ToolCallOptions, type ToolSet } from "ai";
import { z } from "zod";

import {
	type IWorktreeChange, type IWorktreeDiffSection, type IWorktreeReview, readWorktreeDiff, readWorktreeReview,
} from "../sessions/worktreeReview.js";

interface IGitInput {
	/** 查看当前变更概要或单个已发现的变更 */
	readonly action: "status" | "diff";
	/** 仅 diff 接受状态查询返回的变更绝对路径 */
	readonly path?: string | undefined;
}

/**
 * 保持模型函数声明的根为 object，同时拒绝缺少路径或附加无关路径的调用
 * @param input 已限制为只读动作和可选路径的参数
 */
function validGitInput(input: IGitInput): boolean {
	return (input.action === "diff") === (input.path !== undefined);
}

const readGitSchema: z.ZodType<IGitInput> = z.strictObject({
	action: z.enum(["status", "diff"]),
	path: z.string().min(1).optional().describe("仅 diff 必填，传入 status 返回的变更绝对路径"),
}).refine(validGitInput);

interface IChangeStatus extends IWorktreeChange {
	/** 暂存区存在变更 */
	staged: boolean;
	/** 工作树相对暂存区存在变更 */
	unstaged: boolean;
	/** 文件未纳入版本控制 */
	untracked: boolean;
}

/**
 * 保留 Git 原始状态并区分同一路径的两处变更
 * @param change 当前工作树的变更项
 */
function changeStatus(change: IWorktreeChange): IChangeStatus {
	const untracked: boolean = change.index === "?" && change.worktree === "?";
	return { ...change, staged: !untracked && change.index !== " ", unstaged: !untracked && change.worktree !== " ",
		untracked };
}

/**
 * 为实施和规划绑定相同的工作树审阅工具
 * @param executionRoot 启动时确认的执行目录
 */
export function createGitTool(executionRoot: string): ToolSet[string] {
	/**
	 * 用 M2 审阅边界查询 Git，禁止调用方直接传入命令或 Git 参数
	 * @param input 状态查询或已知变更文件的差异查询
	 * @param options SDK 转发的取消信号
	 */
	async function git(input: IGitInput, options: ToolCallOptions): Promise<unknown> {
		const review: IWorktreeReview = await readWorktreeReview(executionRoot, options.abortSignal);
		if (!review.hasGit) {
			return { status: "unavailable", message: "当前目录没有可查询的 Git 工作树。" };
		}

		if (input.action === "status") {
			return { changes: review.changes.slice(0, 100).map(changeStatus), truncated: review.changes.length > 100 };
		}

		let change: IWorktreeChange | undefined;
		for (const candidate of review.changes) {
			if (candidate.path === input.path) {
				change = candidate;
				break;
			}
		}

		if (change === undefined) {
			return { status: "not_found", message: "当前无此文件的 Git 变更。" };
		}

		const sections: readonly IWorktreeDiffSection[] = await readWorktreeDiff(review.root, change, options.abortSignal);
		let remaining: number = 12_000;
		const lines: string[] = [];
		let truncated: boolean = false;
		for (const section of sections) {
			truncated ||= section.status === "truncated";
			lines.push(`${section.kind} · ${section.status}`);
			for (const line of section.lines) {
				if (line.text.length + 1 > remaining) {
					return { diff: lines.join("\n"), truncated: true };
				}

				lines.push(line.text);
				remaining -= line.text.length + 1;
			}
		}

		return { diff: lines.join("\n"), truncated };
	}

	return tool({ description: "只读查询 Git 状态，或用状态返回的绝对路径查看 staged、unstaged 和 untracked 差异。",
		inputSchema: readGitSchema, execute: git });
}
