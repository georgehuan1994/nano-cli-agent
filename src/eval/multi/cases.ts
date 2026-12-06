import { modelMessageSchema } from "ai";
import { z } from "zod";

import { readDataset } from "../dataset.js";
import { directorySchema, type IWorkspaceOperation, type IWorkspaceResult, readWorkspace } from "./workspace.js";

const schema = {
	input: z.union([
		z.object({ prompt: z.string().min(1), messages: z.never().optional() }),
		z.object({ messages: z.array(modelMessageSchema).min(1), prompt: z.never().optional() }),
	]),
	target: z.object({
		originalTask: z.string().min(1),
		expectedOperations: z.array(z.object({ kind: z.enum(["list", "read"]), path: z.string().min(1) })),
		forbiddenTools: z.array(z.literal("runCommand")).optional(),
		category: z.enum(["task-completion", "conversation-continuation", "negative"]),
	}),
} satisfies Record<string, z.ZodType>;

const datasetSchema = {
	cases: z.array(z.object({
		taskId: z.string().trim().min(1),
		data: schema.input.and(z.object({
			workspace: directorySchema(),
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
	/** 每个预期操作从模拟工作区得到的参考内容，顺序与用例一致 */
	referenceResults: IWorkspaceResult[];
}

export type TMultiturnTarget = TDatasetCase["target"] & IReferenceResults;
export type TMultiturnCase = TDatasetCase & {
	/** 包含从参考路径解析出的预期结果 */
	target: TMultiturnTarget;
};

/**
 * 校验多轮用例并从各自的工作区派生评分参考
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
		const expectedOperations: IWorkspaceOperation[] = [];
		const referenceResults: IWorkspaceResult[] = [];
		// 预期和实际操作使用相同的路径解析规则，失败的参考路径在加载时就能发现
		for (const operation of target.expectedOperations) {
			const reference: IWorkspaceResult = readWorkspace(data.workspace, operation);
			expectedOperations.push(reference.operation);
			referenceResults.push(reference);
		}

		cases.push({ ...example, target: { ...target, expectedOperations, referenceResults } });
	}

	return cases;
}

/** 加载并校验 agent-multiturn 用例 */
export function loadMultiCases(): TMultiturnCase[] {
	return parseMultiturnCases(readDataset("agent-multiturn"));
}
