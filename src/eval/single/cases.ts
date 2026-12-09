import { z } from "zod";

import { readDataset, type TSingleSuite } from "../dataset.js";
import { evaluationToolName, type TEvalToolName } from "./tools.js";

const toolNames: z.ZodType<TEvalToolName[]> = z.array(evaluationToolName).min(1);
const schema = {
	entry: z.object({
		taskId: z.string().trim().min(1),
		data: z.object({ prompt: z.string().min(1), tools: toolNames }),
		target: z.discriminatedUnion("category", [
			z.object({ category: z.enum(["golden", "secondary"]), expectedTools: toolNames }),
			z.object({ category: z.literal("negative"), forbiddenTools: toolNames }),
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
	for (const [index, { taskId, data, target }] of cases.entries()) {
		if (taskIds.has(taskId)) {
			context.addIssue({ code: "custom", path: [index, "taskId"], message: `用例 ID 重复：${taskId}` });
		}

		taskIds.add(taskId);
		const offered: Set<TEvalToolName> = new Set(data.tools);
		const negative: boolean = target.category === "negative";
		const field: "expectedTools" | "forbiddenTools" = negative ? "forbiddenTools" : "expectedTools";
		const names: TEvalToolName[] = target.category === "negative" ? target.forbiddenTools : target.expectedTools;
		if (offered.size !== data.tools.length) {
			context.addIssue({ code: "custom", path: [index, "data", "tools"], message: "候选工具不能重复" });
		}

		/**
		 * 判断目标工具是否缺少候选声明
		 * @param name 评分目标中的工具名
		 */
		function isMissing(name: TEvalToolName): boolean {
			return !offered.has(name);
		}

		if (names.some(isMissing) || new Set(names).size !== names.length) {
			context.addIssue({ code: "custom", path: [index, "target", field], message: "评分工具必须唯一且出现在候选中" });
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
 * @param name Shell 工具选择套件的名称
 */
export function loadSingleCases(name: TSingleSuite): TEvalCase[] {
	return parseEvalCases(readDataset(name));
}
