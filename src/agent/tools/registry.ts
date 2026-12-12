import { tool, type ToolSet } from "ai";
import { z } from "zod";

import type { HistoryTurn } from "../context/sessionHistory.js";
import { toolCatalog, type TSource } from "./catalog.js";
import { createExecutionTools, type TExecutionToolSession } from "./execution.js";
import { createGitTool } from "./git.js";
import { createHistoryTools } from "./history.js";
import type { IWebSearchTool } from "./webSearch.js";

/** 获取当前日期和时间 */
function getCurrentDateTime(): { localDateTime: string; timeZone: string; utcDateTime: string } {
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
}

const timeTools: ToolSet = {
	getCurrentDateTime: tool({
		description: "获取运行环境当前的日期、时间和时区。",
		inputSchema: z.object({}),
		execute: getCurrentDateTime,
	}),
};

/**
 * 为模型提供业务工具，并根据当前会话附上历史和本地执行工具
 * @param webSearch 当前模型可用的网页搜索工具
 * @param turn 当前轮次的档案，包含历轮记录和本轮已暂存的消息
 * @param pageLimit 在回查和读取文件时读取当前步骤允许的返回码点数
 * @param executionSession 本轮使用的执行会话，后端可用时才注册本地工具
 * @param planTools 规划轮次附带的受控查询与协作工具，提供时限制本地工具范围
 * @param progressTools 已批准方案的实施进度入口
 */
export function createTools(
	webSearch: IWebSearchTool | undefined,
	turn?: HistoryTurn,
	pageLimit?: () => number,
	executionSession?: TExecutionToolSession,
	planTools?: ToolSet,
	progressTools?: ToolSet,
): ToolSet {
	const { readGit, ...plan }: ToolSet = planTools ?? {};
	const root: string | undefined = executionSession?.available === true ? executionSession.gitWorkspace : undefined;
	const git: ToolSet[string] | undefined = readGit ?? (root === undefined ? undefined : createGitTool(root));
	const sources: Partial<Record<TSource, ToolSet>> = {
		time: timeTools,
		...(webSearch === undefined ? {} : { search: { webSearch } }),
		...(turn === undefined ? {} : { history: createHistoryTools(turn, pageLimit) }),
		...(executionSession?.available === true ? { execution: createExecutionTools(executionSession, pageLimit) } : {}),
		plan,
		...(git === undefined ? {} : { git: { readGit: git } }),
		...(progressTools === undefined ? {} : { progress: progressTools }),
	};
	const mode: "plan" | "implement" = planTools === undefined ? "implement" : "plan";
	const tools: ToolSet = {};
	for (const [source, definitions] of Object.entries(sources)) {
		for (const name of Object.keys(definitions)) {
			if (toolCatalog.get(name)?.source !== source) {
				throw new Error(`工具 ${name} 未登记或与已有能力冲突。`);
			}
		}
	}

	for (const [name, policy] of toolCatalog) {
		const definition: ToolSet[string] | undefined = sources[policy.source]?.[name];
		if (definition !== undefined && (policy.mode === "both" || policy.mode === mode)) {
			tools[name] = definition;
		}
	}

	return tools;
}
