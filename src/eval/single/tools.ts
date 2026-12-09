import { tool, type ToolSet } from "ai";
import { z } from "zod";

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

export const EVALUATION_TOOL_GUIDANCE: string = [
	"Use listFiles for directory listings, readFile for known files, and searchFiles for literal searches in files.",
	"Use applyPatch for file edits, creation, and deletion. Use execCommand to run requested commands and tests.",
	"Use runCode for standalone source execution. For tasks requesting only an explanation, answer without local tools.",
].join(" ");
