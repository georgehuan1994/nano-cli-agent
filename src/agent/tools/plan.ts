import { tool, type ToolSet } from "ai";

import {
	type IPlanDetails, type IPlanQuestionInput, planDetailsSchema, planQuestionSchema, type TPlanOutcome,
} from "../sessions/plan.js";
import { createGitTool } from "./git.js";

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

	return { outcome, tools: {
		askUser: tool({ description: "向用户提交一个影响实施的待答问题，等待用户回答后再继续。候选项可为空。",
			inputSchema: planQuestionSchema, execute: ask }),
		proposePlan: tool({ description: "提交已核实并可供用户批准的计划，包含目标、可执行步骤和验收项。",
			inputSchema: planDetailsSchema, execute: propose }),
		readGit: createGitTool(executionRoot),
	} };
}
