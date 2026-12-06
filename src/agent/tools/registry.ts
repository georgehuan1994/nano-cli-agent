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
 * 为本轮交互注册业务工具和会话回查工具
 * @param apiKey 网关与 DeepSeek Search API 共用的密钥
 * @param turn 当前轮次可查询的会话档案
 * @param pageLimit 历史工具读取一页时可用的码点数
 */
export function createTools(apiKey: string, turn?: HistoryTurn, pageLimit?: () => number): ToolSet {
	return {
		...timeTools,
		webSearch: createWebSearchTool(apiKey),
		...(turn === undefined ? {} : createHistoryTools(turn, pageLimit)),
	};
}
