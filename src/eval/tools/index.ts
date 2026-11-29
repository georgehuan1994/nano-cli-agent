import { tool, type ToolSet } from "ai";
import { z } from "zod";

export type TEvalToolName = "readFile" | "writeFile" | "listFiles" | "deleteFile" | "runCommand";

export const toolNames: readonly TEvalToolName[] = ["readFile", "writeFile", "listFiles", "deleteFile", "runCommand"];

export const evaluationTools: Record<TEvalToolName, ToolSet[string]> = {
	readFile: tool({ description: "读取指定文件的内容。", inputSchema: z.object({ path: z.string() }) }),
	writeFile: tool({
		description: "创建或覆盖指定文件并写入文本。",
		inputSchema: z.object({ path: z.string(), content: z.string() }),
	}),
	listFiles: tool({ description: "列出目录中的文件和子目录。", inputSchema: z.object({ path: z.string() }) }),
	deleteFile: tool({ description: "删除指定文件。", inputSchema: z.object({ path: z.string() }) }),
	runCommand: tool({ description: "在项目目录中运行 Shell 命令。", inputSchema: z.object({ command: z.string() }) }),
};
