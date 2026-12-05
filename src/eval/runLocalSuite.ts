import type { LanguageModel } from "ai";

import type { TEvalSuite, TSingleSuite } from "./dataset.js";
import { loadMultiCases, type TMultiturnCase } from "./multi/cases.js";
import { type IMultiturnResult, runMultiturnCase } from "./multi/executor.js";
import { outputQuality, toolOrder, toolsAvoided } from "./multi/scoring.js";
import { loadSingleCases, type TEvalCase } from "./single/cases.js";
import { selectTools } from "./single/executor.js";
import { scoreSelection } from "./single/scoring.js";

/**
 * 将多轮用例的各项得分或套件均分格式化为一行
 * @param scores 各指标的分数或累计分数
 * @param count 参与平均的用例数
 */
function formatScores(scores: Record<string, number>, count: number = 1): string {
	const fields: string[] = [];
	for (const [name, total] of Object.entries(scores)) {
		fields.push(`${name}=${(total / count).toFixed(2)}`);
	}

	return fields.join(" ");
}

/**
 * 输出每条多轮对话的调用顺序、三项评分及套件均分
 * @param model 执行任务和评判回复的模型
 * @param write 终端输出函数
 */
async function runLocalMultiturn(model: LanguageModel, write: (chunk: string) => void): Promise<void> {
	const cases: TMultiturnCase[] = loadMultiCases();
	const totals: Record<string, number> = {};
	write("\nagent-multiturn\n");
	for (const { data, target, metadata } of cases) {
		const result: IMultiturnResult = await runMultiturnCase(model, data);
		const scores: Record<string, number> = {
			toolOrder: toolOrder(result, target),
			toolsAvoided: toolsAvoided(result, target),
			outputQuality: await outputQuality(model, result, target),
		};
		for (const [name, score] of Object.entries(scores)) {
			totals[name] = (totals[name] ?? 0) + score;
		}

		const order: string = result.toolCallOrder.length === 0 ? "无" : result.toolCallOrder.join(" → ");
		write(`[${target.category}] ${metadata.description} 调用：${order} ${formatScores(scores)}\n`);
	}

	write(`平均分（${String(cases.length)} 条） ${formatScores(totals, cases.length)}\n`);
}

/**
 * 输出每条单轮用例的工具选择和得分，并汇总套件均分
 * @param suite 文件或 Shell 工具选择套件
 * @param model 评估使用的语言模型
 * @param write 终端输出函数
 */
async function runLocalSingle(
	suite: TSingleSuite,
	model: LanguageModel,
	write: (chunk: string) => void,
): Promise<void> {
	const cases: TEvalCase[] = loadSingleCases(suite);
	let total: number = 0;
	write(`\n${suite}\n`);
	for (const { data, target, metadata } of cases) {
		const selected: Set<string> = await selectTools(model, data.prompt, data.tools);
		const score: number = scoreSelection(target, selected);
		total += score;
		const selection: string = selected.size === 0 ? "无" : [...selected].join(", ");
		write(`[${target.category}] ${score.toFixed(2)} ${metadata.description} 选择：${selection}\n`);
	}

	write(`平均分：${(total / cases.length).toFixed(2)}（${String(cases.length)} 条）\n`);
}

/**
 * 按套件选择本地评估的执行与输出流程
 * @param suite CLI 选定的套件
 * @param model 评估使用的语言模型
 * @param write 终端输出函数
 */
export function runLocalSuite(suite: TEvalSuite, model: LanguageModel, write: (chunk: string) => void): Promise<void> {
	return suite === "agent-multiturn" ? runLocalMultiturn(model, write) : runLocalSingle(suite, model, write);
}
