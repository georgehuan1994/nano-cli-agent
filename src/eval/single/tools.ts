import { tool, type ToolSet } from "ai";
import { z } from "zod";

import { toolGuidance } from "../../agent/tools/catalog.js";
import { executionToolDefinitions } from "../../agent/tools/execution.js";

/** 单轮工具选择评估使用的工具声明 */
export const evaluationTools = {
	...executionToolDefinitions,
	/** 旧用例仍可按原工具名读取 */
	runCommand: tool({
		description: "在项目目录中运行 Shell 命令。",
		inputSchema: z.object({ command: z.string() }),
	}),
} satisfies ToolSet;

export type TEvalToolName = keyof typeof evaluationTools;

export const evaluationToolName: z.ZodEnum<{ [TName in TEvalToolName]: TName }> =
	z.enum(Object.keys(evaluationTools) as TEvalToolName[]);

/**
 * 评估也只介绍题目实际启用的工具，避免提示模型选择不可见能力
 * @param available 单题提供的工具声明
 */
export function evaluationGuidance(available: ToolSet): string {
	return [toolGuidance(available),
		"For tasks requesting only an explanation, answer without local tools."].join(" ");
}
