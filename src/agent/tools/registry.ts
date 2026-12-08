import { tool, type ToolSet } from "ai";
import { z } from "zod";

import type { HistoryTurn } from "../context/sessionHistory.js";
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
 * 为模型提供业务工具，有会话档案时再附上搜索和回读工具
 * @param apiKey 网关与 DeepSeek Search API 共用的密钥
 * @param turn 当前轮次的档案，包含历轮记录和本轮已暂存的消息
 * @param pageLimit 在回查工具执行时读取当前步骤允许的返回码点数
 */
export function createTools(apiKey: string, turn?: HistoryTurn, pageLimit?: () => number): ToolSet {
	return {
		...timeTools,
		webSearch: createWebSearchTool(apiKey),
		...(turn === undefined ? {} : createHistoryTools(turn, pageLimit)),
	};
}
