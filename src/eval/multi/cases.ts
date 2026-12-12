import { type ModelMessage, modelMessageSchema } from "ai";
import { z } from "zod";

import { readDataset } from "../dataset.js";
import { evaluationToolName } from "../single/tools.js";
import type { IMockTestCommand } from "./backend.js";
import { directorySchema, type IMockDirectory, type IResolvedEntry, type IWorkspaceOperation, type IWorkspaceResult,
	lookup, patchTarget, readWorkspace, searchWorkspace } from "./workspace.js";

/**
 * 预填消息只允许引用当前评估工具，防止失效的数据进入模型请求
 * @param message 已通过 SDK 校验的完整消息
 */
function knownTools(message: ModelMessage): boolean {
	if (typeof message.content !== "string") {
		for (const part of message.content) {
			if ((part.type === "tool-call" || part.type === "tool-result") &&
				!evaluationToolName.safeParse(part.toolName).success) {
				return false;
			}
		}
	}

	return true;
}

const messageSchema: z.ZodType<ModelMessage> = modelMessageSchema.refine(knownTools, "预填消息引用了未声明的工具");

const schema = {
	input: z.union([
		z.object({ prompt: z.string().min(1), messages: z.never().optional() }),
		z.object({ messages: z.array(messageSchema).min(1), prompt: z.never().optional() }),
	]),
	target: z.object({
		originalTask: z.string().min(1),
		expectedOperations: z.array(z.object({
			kind: z.enum(["list", "read", "search", "patch", "test"]), path: z.string().min(1), value: z.string().optional(),
		})),
		forbiddenTools: z.array(evaluationToolName).optional(),
		category: z.enum(["task-completion", "conversation-continuation", "negative"]),
	}),
} satisfies Record<string, z.ZodType>;

const datasetSchema = {
	cases: z.array(z.object({
		taskId: z.string().trim().min(1),
		data: schema.input.and(z.object({
			workspace: directorySchema(),
			config: z.object({ maxSteps: z.int().positive().default(20) }).prefault({}),
			testCommands: z.array(z.object({
				command: z.string().trim().min(1),
				cwd: z.string().min(1).default("."),
				requires: z.object({ path: z.string().min(1), text: z.string() }),
			})).optional(),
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
 * 派生用例允许的测试命令的规范工作目录和文件路径
 * @param workspace 当前用例的初始目录树
 * @param commands 预先声明的模拟命令与期望正文
 */
function normalizeTestCommands(workspace: IMockDirectory, commands: IMockTestCommand[]): IMockTestCommand[] {
	const seen: Set<string> = new Set();
	const normalized: IMockTestCommand[] = [];
	for (const item of commands) {
		const cwd: string = readWorkspace(workspace, { kind: "list", path: item.cwd }).operation.path;
		const key: string = JSON.stringify([cwd, item.command]);
		if (seen.has(key)) {
			throw new Error(`模拟测试命令重复：${item.command} (${cwd})`);
		}

		seen.add(key);
		const path: string = patchTarget(workspace, item.requires.path);
		normalized.push({ ...item, cwd, requires: { ...item.requires, path } });
	}

	return normalized;
}

/**
 * 从初始工作区或用例显式声明的目标生成评分材料
 * @param workspace 当前用例的目录树
 * @param commands 允许的模拟测试命令
 * @param operation 用例要求的工作区操作
 */
function readReference(
	workspace: IMockDirectory, commands: readonly IMockTestCommand[], operation: IWorkspaceOperation,
): IWorkspaceResult {
	const { kind, path, value }: IWorkspaceOperation = operation;
	if (kind === "patch") {
		return { operation: { ...operation, path: patchTarget(workspace, path) }, output: value ?? "删除文件" };
	}

	if (kind === "search" && value !== undefined && value !== "") {
		const entry: IResolvedEntry = lookup(workspace, path);
		if (typeof entry.node !== "string") {
			return {
				operation: { ...operation, path: entry.path },
				output: JSON.stringify(searchWorkspace(entry.node, entry.path, value)),
			};
		}
	}

	if (kind === "test") {
		const cwd: string = readWorkspace(workspace, { kind: "list", path }).operation.path;
		for (const item of commands) {
			if (item.cwd === cwd && item.command === value) {
				return { operation: { ...operation, path: cwd }, output: "测试通过" };
			}
		}
	}

	if ((kind === "read" || kind === "list") && value === undefined) {
		return readWorkspace(workspace, operation);
	}

	throw new Error(`预期工作区操作未定义：${kind} ${path}`);
}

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
		const testCommands: IMockTestCommand[] = normalizeTestCommands(data.workspace, data.testCommands ?? []);
		const expectedOperations: IWorkspaceOperation[] = [];
		const referenceResults: IWorkspaceResult[] = [];
		// 预期和实际操作使用相同的路径解析规则，失败的参考路径在加载时就能发现
		for (const operation of target.expectedOperations) {
			const reference: IWorkspaceResult = readReference(data.workspace, testCommands, operation);
			expectedOperations.push(reference.operation);
			referenceResults.push(reference);
		}

		cases.push({
			...example,
			data: data.testCommands === undefined ? data : { ...data, testCommands },
			target: { ...target, expectedOperations, referenceResults },
		});
	}

	return cases;
}

/** 加载并校验 agent-multiturn 用例 */
export function loadMultiCases(): TMultiturnCase[] {
	return parseMultiturnCases(readDataset("agent-multiturn"));
}
