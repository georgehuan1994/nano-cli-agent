import { tool, type ToolCallOptions, type ToolSet } from "ai";
import { z } from "zod";

import {
	type IPlanDetails, type IPlanQuestionInput, planDetailsSchema, planQuestionSchema, type TPlanOutcome,
} from "../sessions/plan.js";
import {
	type IWorktreeChange, type IWorktreeDiffSection, type IWorktreeReview, readWorktreeDiff, readWorktreeReview,
} from "../sessions/worktreeReview.js";

type TGitInput = {
	/** 查看当前变更概要 */
	readonly action: "status";
} | {
	/** 查看一条已发现的变更 */
	readonly action: "diff";
	/** 从状态查询中获得的 Git 相对路径 */
	readonly path: string;
};

const readGitSchema: z.ZodType<TGitInput> = z.discriminatedUnion("action", [
	z.strictObject({ action: z.literal("status") }),
	z.strictObject({ action: z.literal("diff"), path: z.string().min(1) }),
]);

type TPlanToolResponse = {
	/** 当前调用是否抢在同批其他问题或提案前被接收 */
	readonly status: "accepted" | "already_selected";
};

export interface IPlanTools {
	/** 此轮公开给模型的规划工具 */
	readonly tools: ToolSet;
	/** 已选中的唯一规划结局，由运行循环在完整工具步骤结束后读取 */
	readonly outcome: () => TPlanOutcome | undefined;
}

/**
 * 规划模式下仅提供受控 Git 查询、提问和提交正式计划
 * @param executionRoot 终端选定的执行目录
 */
export function createPlanTools(executionRoot: string): IPlanTools {
	let selected: TPlanOutcome | undefined;
	/** 读取同一步可能已选择的问题或提案 */
	function outcome(): TPlanOutcome | undefined {
		return selected;
	}

	/**
	 * 同一步可能并行调用多个工具，只接收首个有效终态
	 * @param result 已校验的问题或提案
	 */
	function choose(result: TPlanOutcome): TPlanToolResponse {
		if (selected !== undefined) {
			return { status: "already_selected" };
		}

		selected = result;
		return { status: "accepted" };
	}

	/**
	 * 将用户澄清请求提交给轮次结束后的持久化边界
	 * @param question 模型编写的问题及候选选项
	 */
	function ask(question: IPlanQuestionInput): TPlanToolResponse {
		return choose({ kind: "question", question });
	}

	/**
	 * 接收待用户审阅的结构化计划
	 * @param details 目标、步骤及验收依据
	 */
	function propose(details: IPlanDetails): TPlanToolResponse {
		return choose({ kind: "proposal", details });
	}

	/**
	 * 用 M2 审阅边界查询 Git，禁止调用方直接传入命令或 Git 参数
	 * @param input 状态查询或已知变更文件的差异查询
	 * @param options SDK 转发的取消信号
	 */
	async function git(input: TGitInput, options: ToolCallOptions): Promise<unknown> {
		const review: IWorktreeReview = await readWorktreeReview(executionRoot, options.abortSignal);
		if (!review.hasGit) {
			return { status: "unavailable", message: "当前目录没有可查询的 Git 工作树。" };
		}

		if (input.action === "status") {
			return { changes: review.changes.slice(0, 100), truncated: review.changes.length > 100 };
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
		for (const section of sections) {
			lines.push(`${section.kind} · ${section.status}`);
			for (const line of section.lines) {
				if (line.text.length + 1 > remaining) {
					return { diff: lines.join("\n"), truncated: true };
				}

				lines.push(line.text);
				remaining -= line.text.length + 1;
			}
		}

		return { diff: lines.join("\n") };
	}

	return { outcome, tools: {
		askUser: tool({ description: "向用户提交一个影响实施的待答问题，等待用户回答后再继续。候选项可为空。",
			inputSchema: planQuestionSchema, execute: ask }),
		proposePlan: tool({ description: "提交已核实并可供用户批准的计划，包含目标、可执行步骤和验收项。",
			inputSchema: planDetailsSchema, execute: propose }),
		readGit: tool({ description: "只读查询工作树状态，或查看状态中一条变更文件的差异。",
			inputSchema: readGitSchema, execute: git }),
	} };
}
