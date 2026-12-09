import {
	APICallError,
	generateText,
	type GenerateTextResult,
	type LanguageModel,
	stepCountIs,
	type TelemetrySettings,
	type ToolSet,
} from "ai";

import { SYSTEM_PROMPT } from "../../agent/system/prompt.js";
import { EVALUATION_TOOL_GUIDANCE, evaluationTools, type TEvalToolName } from "./tools.js";

/**
 * 选择工具
 * @param model 使用的语言模型
 * @param prompt 提示词
 * @param tools 可用工具列表
 * @param telemetry 可选的 AI SDK 追踪配置
 * @returns 模型选择的工具集合
 */
export async function selectTools(
	model: LanguageModel,
	prompt: string,
	tools: readonly TEvalToolName[],
	telemetry?: TelemetrySettings,
): Promise<Set<string>> {
	const available: ToolSet = {};
	for (const name of tools) {
		available[name] = evaluationTools[name];
	}

	try {
		const { toolCalls }: GenerateTextResult<ToolSet, never> = await generateText({
			model,
			system: tools.includes("runCommand") ? SYSTEM_PROMPT : `${SYSTEM_PROMPT} ${EVALUATION_TOOL_GUIDANCE}`,
			prompt,
			tools: available,
			stopWhen: stepCountIs(1),
			...(telemetry === undefined ? {} : { experimental_telemetry: telemetry }),
		});
		const selected: Set<string> = new Set();
		for (const { toolName } of toolCalls) {
			selected.add(toolName);
		}

		return selected;
	} catch (error) {
		const status: number | undefined = APICallError.isInstance(error) ? error.statusCode : undefined;
		const message: string =
			status === undefined ? "模型请求失败，请检查网关和模型配置。" : `模型请求失败（HTTP ${String(status)}）。`;
		throw new Error(message, { cause: error });
	}
}
