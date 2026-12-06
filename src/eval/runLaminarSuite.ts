import { createHash } from "node:crypto";

import { evaluate, getTracer } from "@lmnr-ai/lmnr";
import type { LanguageModel, TelemetrySettings } from "ai";

import { shutdownLaminar, type TLaminarConfig } from "../laminar.js";
import type { TEvalSuite } from "./dataset.js";
import { loadMultiCases, type TMultiturnCase, type TMultiturnTarget } from "./multi/cases.js";
import { type IMultiturnResult, runMultiturnCase } from "./multi/executor.js";
import { operationOrder, outputQuality, toolCallEfficiency, toolsAvoided } from "./multi/scoring.js";
import { loadSingleCases, type TEvalCase, type TEvalTarget } from "./single/cases.js";
import { selectTools } from "./single/executor.js";
import { scoreSelection } from "./single/scoring.js";

interface ILaminarSuiteOptions {
	/** 用于标识本次评估的网关模型名称 */
	modelName: string;
	/** 本次上报使用的 Laminar 项目配置 */
	laminarConfig: TLaminarConfig;
}

/**
 * 在 Laminar 初始化后为本次模型调用取得 tracer
 * @param functionId 区分工具选择、多轮执行和回复评分的标识
 */
function getEvalTelemetry(functionId: string): TelemetrySettings {
	return { isEnabled: true, functionId, recordInputs: false, recordOutputs: false, tracer: getTracer() };
}

/**
 * 计算单轮工具选择得分
 * @param output 模型选中的工具名称
 * @param target 用例的评分目标
 */
function scoreToolSelection(output: readonly string[], target?: TEvalTarget): number {
	if (target === undefined) {
		throw new Error("评估用例缺少评分目标。");
	}

	return scoreSelection(target, new Set(output));
}

/**
 * 为上报的用例附上可筛选的类别
 * @param example 已校验的单轮或多轮评估用例
 */
function withCategory<TCase extends TEvalCase | TMultiturnCase>(example: TCase): TCase {
	return { ...example, metadata: { ...example.metadata, category: example.target.category } };
}

/**
 * 记录运行使用的模型、数据和评分规则版本
 * @param suite 本次运行的套件
 * @param model 网关模型名称
 * @param cases 原始用例，按加载顺序计算数据指纹
 */
function runMetadata(
	suite: TEvalSuite,
	model: string,
	cases: readonly (TEvalCase | TMultiturnCase)[],
): Record<string, string> {
	return {
		suite,
		model,
		datasetVersion: createHash("sha256").update(JSON.stringify(cases)).digest("hex"),
		scoringVersion: suite === "agent-multiturn" ? "multiturn-v4" : "selection-v2",
	};
}

/**
 * 运行指定套件并将结果上报到 Laminar
 * @param suite 本次评估的套件名称
 * @param model 执行任务和评判回复的模型
 * @param options 网关模型名称和 Laminar 配置
 */
export async function runLaminarSuite(
	suite: TEvalSuite,
	model: LanguageModel,
	{ modelName, laminarConfig }: ILaminarSuiteOptions,
): Promise<void> {
	const name: string = `${suite} (${modelName})`;
	const config: Parameters<typeof evaluate>[0]["config"] = { ...laminarConfig, concurrencyLimit: 1, trials: 1 };
	try {
		let result: Awaited<ReturnType<typeof evaluate>>;
		if (suite === "agent-multiturn") {
			const cases: TMultiturnCase[] = loadMultiCases();
			/**
			 * 执行单条模拟工具对话
			 * @param data 用例的起始对话、模拟工作区和步数上限
			 */
			function executeConversation(data: TMultiturnCase["data"]): Promise<IMultiturnResult> {
				return runMultiturnCase(model, data, getEvalTelemetry("agent-multiturn-eval"));
			}

			/**
			 * 由同一模型结合本条输入对话和执行记录评价最终回复
			 * @param output 本轮执行记录
			 * @param target 用例的评分目标
			 * @param data Laminar 为本条用例传入的原始数据
			 */
			function judgeReply(
				output: IMultiturnResult,
				target?: TMultiturnTarget,
				data?: TMultiturnCase["data"],
			): Promise<number> {
				return outputQuality(model, output, target, data, getEvalTelemetry("agent-multiturn-judge"));
			}

			result = await evaluate({
				name,
				config,
				data: cases.map(withCategory),
				executor: executeConversation,
				evaluators: { operationOrder, toolCallEfficiency, toolsAvoided, outputQuality: judgeReply },
				groupName: "nano-cli-agent-multiturn",
				metadata: runMetadata(suite, modelName, cases),
			});
		} else {
			const cases: TEvalCase[] = loadSingleCases(suite);
			/**
			 * 请求单轮模型决策并返回可上报的工具列表
			 * @param data 用例提示和候选工具
			 */
			async function executeSelection({ prompt, tools }: TEvalCase["data"]): Promise<string[]> {
				return [...(await selectTools(model, prompt, tools, getEvalTelemetry("tool-selection-eval")))];
			}

			result = await evaluate({
				name,
				config,
				data: cases.map(withCategory),
				executor: executeSelection,
				evaluators: { tool_selection_accuracy: scoreToolSelection },
				groupName: `nano-cli-agent-tool-selection-${suite}`,
				metadata: runMetadata(suite, modelName, cases),
			});
		}

		if (result === undefined || result.errorMessage !== undefined) {
			throw new Error(`Laminar 评估失败：${result?.errorMessage ?? "未返回运行结果。"}`);
		}
	} finally {
		await shutdownLaminar();
	}
}
