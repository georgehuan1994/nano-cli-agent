import { tool, type ToolSet } from "ai";
import { z } from "zod";

/** 单轮工具选择评估使用的工具声明 */
export const evaluationTools = {
	runCommand: tool({
		description: "在项目目录中运行 Shell 命令。",
		inputSchema: z.object({ command: z.string() }),
	}),
} satisfies ToolSet;

export type TEvalToolName = keyof typeof evaluationTools;
