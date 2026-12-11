import { tool, type ToolSet } from "ai";
import { z } from "zod";

import type { HistoryTurn } from "../context/sessionHistory.js";
import { createExecutionTools, type TExecutionToolSession } from "./execution.js";
import { createHistoryTools } from "./history.js";
import { createWebSearchTool } from "./webSearch.js";

const timeTools: ToolSet = {
	/** 获取当前日期和时间 */
	getCurrentDateTime: tool({
		description: "获取运行环境当前的日期、时间和时区。",
		inputSchema: z.object({}),
		execute: (): { localDateTime: string; timeZone: string; utcDateTime: string } => {
			const now: Date = new Date();
			const formatter: Intl.DateTimeFormat = new Intl.DateTimeFormat("zh-CN", {
				dateStyle: "full",
				timeStyle: "medium",
				hourCycle: "h23",
			});

			return {
				localDateTime: formatter.format(now),
				timeZone: formatter.resolvedOptions().timeZone,
				utcDateTime: now.toISOString(),
			};
		},
	}),
};

/**
 * 为模型提供业务工具，并根据当前会话附上历史和本地执行工具
 * @param searchApiKey DeepSeek Search API 的密钥，缺少时不注册网页搜索
 * @param turn 当前轮次的档案，包含历轮记录和本轮已暂存的消息
 * @param pageLimit 在回查工具执行时读取当前步骤允许的返回码点数
 * @param executionSession 本轮使用的执行会话，后端可用时才注册本地工具
 * @param planTools 规划轮次附带的受控查询与协作工具，提供时限制本地工具范围
 */
export function createTools(
	searchApiKey: string | undefined,
	turn?: HistoryTurn,
	pageLimit?: () => number,
	executionSession?: TExecutionToolSession,
	planTools?: ToolSet,
): ToolSet {
	const historyTools: ToolSet = turn === undefined ? {} : createHistoryTools(turn, pageLimit);
	const execution: ReturnType<typeof createExecutionTools> | undefined =
		executionSession?.available === true ? createExecutionTools(executionSession) : undefined;
	if (planTools !== undefined) {
		return {
			...historyTools, ...planTools,
			...(execution === undefined ? {} : {
				listFiles: execution.listFiles, readFile: execution.readFile, searchFiles: execution.searchFiles,
			}),
		};
	}

	return {
		...timeTools,
		...(searchApiKey === undefined ? {} : { webSearch: createWebSearchTool(searchApiKey) }),
		...historyTools,
		...execution,
	};
}
