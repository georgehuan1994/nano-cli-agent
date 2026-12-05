import { z } from "zod";

import { readDataset, type TSingleSuite } from "../dataset.js";
import { type TEvalToolName, toolNames } from "./tools.js";

const toolNameSchema: z.ZodType<TEvalToolName> = z.enum(toolNames);
const schema = {
	entry: z.object({
		taskId: z.string().trim().min(1),
		data: z.object({ prompt: z.string().min(1), tools: z.array(toolNameSchema).min(1) }),
		target: z.discriminatedUnion("category", [
			z.object({ category: z.enum(["golden", "secondary"]), expectedTools: z.array(toolNameSchema).min(1) }),
			z.object({ category: z.literal("negative"), forbiddenTools: z.array(toolNameSchema).min(1) }),
		]),
		metadata: z.object({ description: z.string().min(1) }),
	}),
} satisfies Record<string, z.ZodType>;

export type TEvalCase = z.infer<typeof schema.entry>;
export type TEvalTarget = TEvalCase["target"];

/**
 * 检查用例标识唯一且目标工具都在候选范围内
 * @param cases 通过字段校验的单轮用例
 * @param context 记录 Zod 校验错误及其数据路径
 */
function validateCases(cases: TEvalCase[], context: z.RefinementCtx): void {
	const taskIds: Set<string> = new Set();
	for (const [index, { taskId, data, target }] of cases.entries()) {
		if (taskIds.has(taskId)) {
			context.addIssue({ code: "custom", path: [index, "taskId"], message: `用例 ID 重复：${taskId}` });
		}

		taskIds.add(taskId);
		const targetTools: readonly TEvalToolName[] =
			target.category === "negative" ? target.forbiddenTools : target.expectedTools;
		for (const name of targetTools) {
			if (!data.tools.includes(name)) {
				context.addIssue({ code: "custom", path: [index, "target"], message: `目标工具不在候选列表中：${name}` });
			}
		}
	}
}

const casesSchema: z.ZodType<TEvalCase[]> = z.array(schema.entry).min(1).superRefine(validateCases);

/**
 * 将原始数据校验为单轮工具选择用例
 * @param dataset JSON 解析后的数据
 */
export function parseEvalCases(dataset: unknown): TEvalCase[] {
	return casesSchema.parse(dataset);
}

/**
 * 加载单轮工具选择用例
 * @param name 文件或 Shell 工具套件的名称
 */
export function loadSingleCases(name: TSingleSuite): TEvalCase[] {
	return parseEvalCases(readDataset(name));
}
