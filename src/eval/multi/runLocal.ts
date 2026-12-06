import type { LanguageModel } from "ai";

import type { ILocalSuiteOutput } from "../localOutput.js";
import type { TMultiturnCase } from "./cases.js";
import { type IMultiturnResult, runMultiturnCase } from "./executor.js";
import {
	formatCaseHeader,
	formatExecution,
	formatJudgment,
	formatSummary,
	type IMultiturnTotals,
} from "./report.js";
import {
	getForbiddenToolsUsed,
	getOperationOrderMatch,
	getToolCallEfficiency,
	type IOperationOrderMatch,
	type IToolCallEfficiency,
	judgeOutputQuality,
	type TJudgeResult,
} from "./scoring.js";

/**
 * 边执行多轮用例边保存诊断记录，返回本套件的评分汇总
 * @param model 执行任务和评判回复的模型
 * @param cases 按数据集顺序运行的全部用例
 * @param output 保存报告并记录执行阶段的输出接口
 */
export async function runLocalMultiturn(
	model: LanguageModel,
	cases: readonly TMultiturnCase[],
	output: ILocalSuiteOutput,
): Promise<string> {
	const totals: IMultiturnTotals = {
		orderRatioSum: 0, efficiencyScoreSum: 0, qualityScoreSum: 0, restrictedCases: 0, violations: 0,
	};
	for (const [index, example] of cases.entries()) {
		const { data, target, taskId }: TMultiturnCase = example;
		output.beginCase(taskId);
		await output.write(formatCaseHeader(example, index + 1, cases.length));
		const result: IMultiturnResult = await runMultiturnCase(model, data);
		const order: IOperationOrderMatch = getOperationOrderMatch(result, target);
		const efficiency: IToolCallEfficiency = getToolCallEfficiency(result, order);
		const forbiddenUsed: string[] = getForbiddenToolsUsed(result, target);
		// 等待执行记录写入报告，裁判请求失败时仍可回看完整对话与调用过程
		await output.write(formatExecution(example, result, order, efficiency, forbiddenUsed));

		output.beginJudgment();
		const quality: TJudgeResult = await judgeOutputQuality(model, result, target, data);
		await output.write(formatJudgment(quality));
		output.completeCase();
		totals.orderRatioSum += order.ratio;
		totals.efficiencyScoreSum += efficiency.score;
		totals.qualityScoreSum += quality.score;
		totals.restrictedCases += Number((target.forbiddenTools?.length ?? 0) > 0);
		totals.violations += Number(forbiddenUsed.length > 0);
	}

	return formatSummary(totals, cases.length);
}
