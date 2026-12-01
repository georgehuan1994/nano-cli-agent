import { createHash } from "node:crypto";

import { type Datapoint, evaluate, getTracer } from "@lmnr-ai/lmnr";
import type { LanguageModel } from "ai";

import { shutdownLaminar, type TLaminarConfig } from "../laminar.js";
import { loadSuite, scoreSelection, type TEvalCase, type TEvalSuite, type TEvalTarget } from "./suite.js";
import { selectTools } from "./tools/executor.js";

function scoreToolSelection(output: readonly string[], target?: TEvalTarget): number {
	if (target === undefined) {
		throw new Error("评估用例缺少评分目标。");
	}

	return scoreSelection(target, new Set(output));
}

export async function runLaminarSuite(
	suite: TEvalSuite,
	model: LanguageModel,
	{ modelName, laminarConfig }: { modelName: string; laminarConfig: TLaminarConfig },
): Promise<void> {
	const cases: TEvalCase[] = loadSuite(suite);
	const datasetVersion: string = createHash("sha256").update(JSON.stringify(cases)).digest("hex");

	try {
		const result: Awaited<ReturnType<typeof evaluate>> = await evaluate<TEvalCase["data"], TEvalTarget, string[]>({
			data: cases.map(
				(evalCase): Datapoint<TEvalCase["data"], TEvalTarget> => ({
					...evalCase,
					metadata: { ...evalCase.metadata, category: evalCase.target.category },
				}),
			),
			executor: async ({ prompt, tools }): Promise<string[]> => [
				...(await selectTools(model, prompt, tools, {
					isEnabled: true,
					functionId: "tool-selection-eval",
					recordInputs: false,
					recordOutputs: false,
					tracer: getTracer(),
				})),
			],
			evaluators: { tool_selection_score: scoreToolSelection },
			groupName: `nano-cli-agent-tool-selection-${suite}`,
			name: `${suite} (${modelName})`,
			metadata: { suite, model: modelName, datasetVersion, scoringVersion: "selection-v1" },
			config: { ...laminarConfig, concurrencyLimit: 1, trials: 1 },
		});
		if (result === undefined || result.errorMessage !== undefined) {
			throw new Error(`Laminar 评估失败：${result?.errorMessage ?? "未返回运行结果。"}`);
		}
	} finally {
		await shutdownLaminar();
	}
}
