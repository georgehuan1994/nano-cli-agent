import {
	APICallError,
	generateText,
	type GenerateTextResult,
	type LanguageModel,
	stepCountIs,
	type TelemetrySettings,
	tool,
	type ToolSet,
} from "ai";
import { z } from "zod";

import { SYSTEM_PROMPT } from "../../agent/system/prompt.js";
import type { TMultiturnCase } from "./cases.js";
import { type IMockDirectory, type IWorkspaceOperation, type IWorkspaceResult, mockShell } from "./workspace.js";

interface ICommandInput {
	/** 模型请求在当前模拟项目执行的命令 */
	command: string;
}

interface IMultiturnStep {
	/** 当前步骤生成的文本 */
	text: string;
	/** 当前步骤中模型请求的工具及参数，按调用顺序排列 */
	toolCalls: {
		/** 将本次调用与对应的工具结果关联 */
		toolCallId: string;
		/** 模型请求调用的工具名 */
		toolName: string;
		/** 模型提交给工具的参数 */
		args: unknown;
	}[];
	/** 工具执行后交还给模型的结果 */
	toolResults: {
		/** 与模型发出的工具调用 ID 一致 */
		toolCallId: string;
		/** 返回结果的工具名 */
		toolName: string;
		/** 模拟工具返回的内容 */
		result?: unknown;
		/** 工具失败时反馈给模型的错误说明 */
		error?: string;
	}[];
}

export interface IMultiturnResult {
	/** 最后一个模型步骤的回复，可因耗尽步数而为空 */
	text: string;
	/** 模型每次生成的文本、工具调用及结果 */
	steps: IMultiturnStep[];
	/** 跨步骤调用过的工具，按首次出现顺序去重 */
	toolsUsed: string[];
	/** 跨步骤的完整工具调用顺序，保留重复项 */
	toolCallOrder: string[];
	/** 模拟器成功完成的操作，按执行顺序保留规范路径和重复项 */
	successfulOperations: IWorkspaceOperation[];
}

/**
 * 将 runCommand 绑定到本轮独立的工作区和成功操作记录
 * @param workspace 本条用例的模拟项目目录树
 * @param successfulOperations 当前执行的操作记录
 */
function buildMockTools(workspace: IMockDirectory, successfulOperations: IWorkspaceOperation[]): ToolSet {
	/**
	 * 执行模拟命令并记录成功解析的操作
	 * @param input 通过工具 schema 校验的命令
	 */
	function execute(input: ICommandInput): string {
		const { operation, output }: IWorkspaceResult = mockShell(workspace, input.command);
		// 模拟器抛错时由 SDK 产生 tool-error，只有完成的操作才能作为评分依据
		successfulOperations.push(operation);
		return output;
	}

	return {
		runCommand: tool({
			description: "执行一条模拟 shell 命令，支持 ls [目录] 和 cat 文件，路径相对于项目根目录。",
			inputSchema: z.object({ command: z.string() }),
			execute,
		}),
	};
}

/**
 * 从新任务或预填历史进入 Agent 循环，记录每次模型决策及其工具结果
 * @param model 网关提供的语言模型
 * @param data 用例的初始输入、模拟工作区和步数限制
 * @param telemetry 启用 Laminar 时使用的 AI SDK 追踪配置
 */
export async function runMultiturnCase(
	model: LanguageModel,
	data: TMultiturnCase["data"],
	telemetry?: TelemetrySettings,
): Promise<IMultiturnResult> {
	const successfulOperations: IWorkspaceOperation[] = [];
	let result: GenerateTextResult<ToolSet, never>;
	try {
		result = await generateText({
			model,
			// 预填历史按原样续写，仅为新任务补入 Agent 的 system prompt
			...(data.messages === undefined
				? { system: SYSTEM_PROMPT, prompt: data.prompt }
				: { messages: data.messages }),
			tools: buildMockTools(data.workspace, successfulOperations),
			stopWhen: stepCountIs(data.config.maxSteps),
			...(telemetry === undefined ? {} : { experimental_telemetry: telemetry }),
		});
	} catch (error) {
		const status: number | undefined = APICallError.isInstance(error) ? error.statusCode : undefined;
		const message: string =
			status === undefined ? "模型请求失败，请检查网关和模型配置。" : `模型请求失败（HTTP ${String(status)}）。`;
		throw new Error(message, { cause: error });
	}

	const toolCallOrder: string[] = [];
	const steps: IMultiturnStep[] = [];
	// result.toolCalls 只含最后一步，需逐步保留重复调用及中间的模拟结果
	for (const { text, toolCalls, content } of result.steps) {
		const step: IMultiturnStep = { text, toolCalls: [], toolResults: [] };
		for (const call of toolCalls) {
			step.toolCalls.push({ toolCallId: call.toolCallId, toolName: call.toolName, args: call.input });
			toolCallOrder.push(call.toolName);
		}

		// SDK 的 toolResults 只含成功结果，路径错误需从步骤内容中一并记录
		for (const part of content) {
			if (part.type === "tool-result") {
				step.toolResults.push({ toolCallId: part.toolCallId, toolName: part.toolName, result: part.output });
			} else if (part.type === "tool-error") {
				const error: string = part.error instanceof Error ? part.error.message : "模拟工具调用失败";
				step.toolResults.push({ toolCallId: part.toolCallId, toolName: part.toolName, error });
			}
		}

		steps.push(step);
	}

	return { text: result.text, steps, toolsUsed: [...new Set(toolCallOrder)], toolCallOrder, successfulOperations };
}
