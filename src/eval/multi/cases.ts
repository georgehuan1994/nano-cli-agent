import { modelMessageSchema } from "ai";
import { z } from "zod";

import { readDataset } from "../dataset.js";

const schema = {
	input: z.union([
		z.object({ prompt: z.string().min(1), messages: z.never().optional() }),
		z.object({ messages: z.array(modelMessageSchema).min(1), prompt: z.never().optional() }),
	]),
	mockTool: z.object({
		description: z.string().min(1),
		parameters: z.record(z.string().min(1), z.literal("string")),
		mockReturn: z.string(),
	}),
	target: z.object({
		originalTask: z.string().min(1),
		expectedToolOrder: z.array(z.string().min(1)),
		forbiddenTools: z.array(z.string().min(1)).optional(),
		mockToolResults: z.record(z.string().min(1), z.string()),
		category: z.enum(["task-completion", "conversation-continuation", "negative"]),
	}),
} satisfies Record<string, z.ZodType>;

const datasetSchema = {
	cases: z.array(z.object({
		taskId: z.string().trim().min(1),
		data: schema.input.and(z.object({
			mockTools: z.record(z.string().min(1), schema.mockTool),
			config: z.object({ maxSteps: z.int().positive().default(20) }).prefault({}),
		})),
		target: schema.target,
		metadata: z.object({ description: z.string().min(1) }),
	})).min(1),
} satisfies Record<string, z.ZodType>;

export type TMultiturnCase = z.infer<typeof datasetSchema.cases>[number];
export type TMultiturnTarget = TMultiturnCase["target"];

/**
 * 校验多轮用例及评分目标引用的模拟工具
 * @param dataset 从用例文件解析出的 JSON
 */
export function parseMultiturnCases(dataset: unknown): TMultiturnCase[] {
	const cases: TMultiturnCase[] = datasetSchema.cases.parse(dataset);
	const taskIds: Set<string> = new Set();
	for (const { taskId, data, target } of cases) {
		if (taskIds.has(taskId)) {
			throw new Error(`用例 ID 重复：${taskId}`);
		}

		taskIds.add(taskId);
		for (const name of [...target.expectedToolOrder, ...(target.forbiddenTools ?? [])]) {
			if (!Object.hasOwn(data.mockTools, name)) {
				throw new Error(`${taskId} 的目标工具未在 mockTools 中定义：${name}`);
			}
		}

		// 评分模型看到的参考结果应与执行器提供给 Agent 的内容一致
		for (const [name, result] of Object.entries(target.mockToolResults)) {
			if (data.mockTools[name]?.mockReturn !== result) {
				throw new Error(`${taskId} 的 mockToolResults 与 mockTools 不一致：${name}`);
			}
		}
	}

	return cases;
}

/** 加载并校验 agent-multiturn 用例 */
export function loadMultiCases(): TMultiturnCase[] {
	return parseMultiturnCases(readDataset("agent-multiturn"));
}
