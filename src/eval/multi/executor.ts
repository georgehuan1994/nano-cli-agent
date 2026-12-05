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

interface IMultiturnStep {
	/** 当前步骤生成的文本 */
	text: string;
	/** 当前步骤中模型请求的工具及参数，按调用顺序排列 */
	toolCalls: {
		/** 数据集中定义的工具名 */
		toolName: string;
		/** 模型提交给工具的参数 */
		args: unknown;
	}[];
	/** 工具执行后交还给模型的结果 */
	toolResults: {
		/** 返回结果的工具名 */
		toolName: string;
		/** 模拟工具返回的内容 */
		result: unknown;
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
}

/**
 * 根据用例的参数定义构造仅返回固定结果的工具
 * @param mockTools 本条用例可用的工具及模拟结果
 */
function buildMockTools(mockTools: TMultiturnCase["data"]["mockTools"]): ToolSet {
	const tools: ToolSet = {};
	for (const [name, fixture] of Object.entries(mockTools)) {
		const parameters: Record<string, z.ZodString> = {};
		for (const key of Object.keys(fixture.parameters)) {
			parameters[key] = z.string();
		}

		/** 返回此用例配置的工具结果 */
		function execute(): string {
			return fixture.mockReturn;
		}

		tools[name] = tool({ description: fixture.description, inputSchema: z.object(parameters), execute });
	}

	return tools;
}

/**
 * 从新任务或预填历史进入 Agent 循环，记录每次模型决策及其工具结果
 * @param model 网关提供的语言模型
 * @param data 用例的初始输入、工具和步数限制
 * @param telemetry 启用 Laminar 时使用的 AI SDK 追踪配置
 */
export async function runMultiturnCase(
	model: LanguageModel,
	data: TMultiturnCase["data"],
	telemetry?: TelemetrySettings,
): Promise<IMultiturnResult> {
	let result: GenerateTextResult<ToolSet, never>;
	try {
		result = await generateText({
			model,
			// 预填历史按原样续写，仅为新任务补入 Agent 的 system prompt
			...(data.messages === undefined
				? { system: SYSTEM_PROMPT, prompt: data.prompt }
				: { messages: data.messages }),
			tools: buildMockTools(data.mockTools),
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
	for (const { text, toolCalls, toolResults } of result.steps) {
		const step: IMultiturnStep = { text, toolCalls: [], toolResults: [] };
		for (const call of toolCalls) {
			step.toolCalls.push({ toolName: call.toolName, args: call.input });
			toolCallOrder.push(call.toolName);
		}

		for (const output of toolResults) {
			step.toolResults.push({ toolName: output.toolName, result: output.output });
		}

		steps.push(step);
	}

	return { text: result.text, steps, toolsUsed: [...new Set(toolCallOrder)], toolCallOrder };
}
