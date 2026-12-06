import { modelMessageSchema } from "ai";
import { z } from "zod";

import { readDataset } from "../dataset.js";
import { directorySchema, readWorkspace } from "./workspace.js";

type TFileToolName = "readFile" | "listFiles";
export type TMockToolName = TFileToolName | "shell";

const referenceTools: readonly TFileToolName[] = ["readFile", "listFiles"];
const mockToolNames: readonly TMockToolName[] = [...referenceTools, "shell"];

const schema = {
	input: z.union([
		z.object({ prompt: z.string().min(1), messages: z.never().optional() }),
		z.object({ messages: z.array(modelMessageSchema).min(1), prompt: z.never().optional() }),
	]),
	mockTool: z.object({
		description: z.string().min(1),
	}),
	target: z.object({
		originalTask: z.string().min(1),
		expectedToolOrder: z.array(z.string().min(1)),
		forbiddenTools: z.array(z.string().min(1)).optional(),
		referencePaths: z.partialRecord(z.enum(referenceTools), z.string().min(1)),
		category: z.enum(["task-completion", "conversation-continuation", "negative"]),
	}),
} satisfies Record<string, z.ZodType>;

const datasetSchema = {
	cases: z.array(z.object({
		taskId: z.string().trim().min(1),
		data: schema.input.and(z.object({
			workspace: directorySchema(),
			mockTools: z.partialRecord(z.enum(mockToolNames), schema.mockTool),
			config: z.object({ maxSteps: z.int().positive().default(20) }).prefault({}),
		})),
		target: schema.target,
		metadata: z.object({ description: z.string().min(1) }),
	})).min(1),
} satisfies Record<string, z.ZodType>;

export type TMultiturnInput = z.infer<typeof schema.input>;
type TDatasetCase = z.infer<typeof datasetSchema.cases>[number];

/** 从与 Agent 相同的目录树读取评分参考，避免参考答案和工具结果分歧 */
interface IReferenceResults {
	/** 每种参考工具对预期路径返回的内容 */
	mockToolResults: Record<string, string>;
}

export type TMultiturnTarget = Omit<TDatasetCase["target"], "referencePaths"> & IReferenceResults;
export type TMultiturnCase = TDatasetCase & {
	/** 包含从参考路径解析出的预期结果 */
	target: TMultiturnTarget;
};

/**
 * 校验多轮用例及评分目标引用的模拟工具
 * @param dataset 从用例文件解析出的 JSON
 */
export function parseMultiturnCases(dataset: unknown): TMultiturnCase[] {
	const cases: TMultiturnCase[] = [];
	const taskIds: Set<string> = new Set();
	for (const example of datasetSchema.cases.parse(dataset)) {
		const { taskId, data, target }: TDatasetCase = example;
		if (taskIds.has(taskId)) {
			throw new Error(`用例 ID 重复：${taskId}`);
		}

		taskIds.add(taskId);
		const referencedTools: string[] = [
			...target.expectedToolOrder, ...(target.forbiddenTools ?? []), ...Object.keys(target.referencePaths),
		];
		for (const name of referencedTools) {
			if (!Object.hasOwn(data.mockTools, name)) {
				throw new Error(`${taskId} 的目标工具未在 mockTools 中定义：${name}`);
			}
		}

		const mockToolResults: Record<string, string> = {};
		for (const name of referenceTools) {
			const path: string | undefined = target.referencePaths[name];
			if (path !== undefined) {
				mockToolResults[name] = readWorkspace(data.workspace, name, path);
			}
		}

		cases.push({ ...example, target: { ...target, mockToolResults } });
	}

	return cases;
}

/** 加载并校验 agent-multiturn 用例 */
export function loadMultiCases(): TMultiturnCase[] {
	return parseMultiturnCases(readDataset("agent-multiturn"));
}
