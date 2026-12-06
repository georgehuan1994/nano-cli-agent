import { z } from "zod";

import { readDataset, type TSingleSuite } from "../dataset.js";
import type { TEvalToolName } from "./tools.js";

const commandTools: z.ZodType<[TEvalToolName]> = z.tuple([z.literal("runCommand")]);
const schema = {
	entry: z.object({
		taskId: z.string().trim().min(1),
		data: z.object({ prompt: z.string().min(1), tools: commandTools }),
		target: z.discriminatedUnion("category", [
			z.object({ category: z.enum(["golden", "secondary"]), expectedTools: commandTools }),
			z.object({ category: z.literal("negative"), forbiddenTools: commandTools }),
		]),
		metadata: z.object({ description: z.string().min(1) }),
	}),
} satisfies Record<string, z.ZodType>;

export type TEvalCase = z.infer<typeof schema.entry>;
export type TEvalTarget = TEvalCase["target"];

/**
 * 检查每条用例的标识唯一
 * @param cases 通过字段校验的单轮用例
 * @param context 记录 Zod 校验错误及其数据路径
 */
function validateCases(cases: TEvalCase[], context: z.RefinementCtx): void {
	const taskIds: Set<string> = new Set();
	for (const [index, { taskId }] of cases.entries()) {
		if (taskIds.has(taskId)) {
			context.addIssue({ code: "custom", path: [index, "taskId"], message: `用例 ID 重复：${taskId}` });
		}

		taskIds.add(taskId);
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
 * @param name Shell 工具选择套件的名称
 */
export function loadSingleCases(name: TSingleSuite): TEvalCase[] {
	return parseEvalCases(readDataset(name));
}
