import { readFileSync } from "node:fs";

import type { LanguageModel } from "ai";
import { z } from "zod";

import { selectTools } from "./tools/executor.js";
import { type TEvalToolName, toolNames } from "./tools/registry.js";

export type TEvalSuite = "file-tools" | "shell-tools";

const toolNameSchema: z.ZodType<TEvalToolName> = z.enum(toolNames);
const schema = {
	cases: z
		.array(
			z.object({
				taskId: z.string().trim().min(1),
				data: z.object({ prompt: z.string().min(1), tools: z.array(toolNameSchema).min(1) }),
				target: z.discriminatedUnion("category", [
					z.object({ category: z.enum(["golden", "secondary"]), expectedTools: z.array(toolNameSchema).min(1) }),
					z.object({ category: z.literal("negative"), forbiddenTools: z.array(toolNameSchema).min(1) }),
				]),
				metadata: z.object({ description: z.string().min(1) }),
			}),
		)
		.min(1)
		.superRefine((cases, context): void => {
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
		}),
} satisfies Record<string, z.ZodType>;

export type TEvalCase = z.infer<typeof schema.cases>[number];
export type TEvalTarget = TEvalCase["target"];

export function parseEvalCases(dataset: unknown): TEvalCase[] {
	return schema.cases.parse(dataset);
}

export function loadSuite(suite: TEvalSuite): TEvalCase[] {
	const dataset: unknown = JSON.parse(readFileSync(new URL(`../../evals/data/${suite}.json`, import.meta.url), "utf8"));
	return parseEvalCases(dataset);
}

/**
 * 按用例类别给工具选择打分，返回 0 到 1 的单条用例分数
 * @param target 用例的目标信息，包括类别和期望/禁用工具
 * @param selected 实际选择的工具集合
 * @returns 单条用例的得分
 */
export function scoreSelection(target: TEvalTarget, selected: ReadonlySet<string>): number {
	if (target.category === "negative") {
		// 负例只检查有没有误选禁用工具
		return target.forbiddenTools.some((name): boolean => selected.has(name)) ? 0 : 1;
	}

	// 期望工具去重后，两个集合的交集大小就是选对的工具数
	const expected: Set<TEvalToolName> = new Set(target.expectedTools);
	const matches: number = [...expected].filter((name): boolean => selected.has(name)).length;
	if (target.category === "golden") {
		// 必选工具全部命中就得满分，多选不扣分
		return Number(matches === expected.size);
	}

	// secondary 用标准 F1（精确率和召回率的调和平均），同时惩罚多选和漏选
	return (2 * matches) / (selected.size + expected.size);
}

/**
 * 本地运行评估套件
 * @param suite 评估套件名称，对应 evals/data 下的 JSON 文件
 * @param model 使用的语言模型
 * @param write 写入评估输出
 */
export async function runLocalSuite(
	suite: TEvalSuite,
	model: LanguageModel,
	write: (chunk: string) => void,
): Promise<void> {
	const cases: TEvalCase[] = loadSuite(suite);

	let total: number = 0;
	write(`\n${suite}\n`);

	for (const { data, target, metadata } of cases) {
		// 向模型传递提示词和可用工具，获取模型选择的工具集合
		const selected: Set<string> = await selectTools(model, data.prompt, data.tools);
		// 计算该用例的得分
		const score: number = scoreSelection(target, selected);
		total += score;
		const selection: string = selected.size === 0 ? "无" : [...selected].join(", ");
		write(`[${target.category}] ${score.toFixed(2)} ${metadata.description} 选择：${selection}\n`);
	}

	write(`平均分：${(total / cases.length).toFixed(2)}（${String(cases.length)} 条）\n`);
}
