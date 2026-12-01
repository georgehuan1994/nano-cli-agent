import { APICallError, generateText, type GenerateTextResult, type LanguageModel, stepCountIs, type ToolSet } from "ai";

import { EVAL_SYSTEM_PROMPT } from "../system/prompt.js";
import { evaluationTools, type TEvalToolName } from "./registry.js";

type TEvalTelemetry = NonNullable<Parameters<typeof generateText>[0]["experimental_telemetry"]>;

/**
 * 选择工具
 * @param model 使用的语言模型
 * @param prompt 提示词
 * @param tools 可用工具列表
 * @returns 模型选择的工具集合
 */
export async function selectTools(
	model: LanguageModel,
	prompt: string,
	tools: readonly TEvalToolName[],
	telemetry?: TEvalTelemetry,
): Promise<Set<string>> {
	const available: ToolSet = {};
	for (const name of tools) {
		available[name] = evaluationTools[name];
	}

	try {
		const { toolCalls }: GenerateTextResult<ToolSet, never> = await generateText({
			model,
			system: EVAL_SYSTEM_PROMPT,
			prompt,
			tools: available,
			stopWhen: stepCountIs(1),
			...(telemetry === undefined ? {} : { experimental_telemetry: telemetry }),
		});
		return new Set(toolCalls.map(({ toolName }): string => toolName));
	} catch (error) {
		const status: number | undefined = APICallError.isInstance(error) ? error.statusCode : undefined;
		const message: string =
			status === undefined ? "模型请求失败，请检查网关和模型配置。" : `模型请求失败（HTTP ${String(status)}）。`;
		throw new Error(message, { cause: error });
	}
}
