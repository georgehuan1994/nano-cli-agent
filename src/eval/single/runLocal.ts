import { stripVTControlCharacters } from "node:util";

import type { LanguageModel } from "ai";

import type { ILocalSuiteOutput } from "../localOutput.js";
import { codeSpan } from "../markdown.js";
import type { TEvalCase, TEvalTarget } from "./cases.js";
import { selectTools } from "./executor.js";
import { scoreSelection } from "./scoring.js";

const categoryLabels = {
	golden: "黄金（golden）",
	secondary: "次要（secondary）",
	negative: "负面（negative）",
} satisfies Record<TEvalTarget["category"], string>;

/**
 * 避免提示词或标识符中的竖线、换行拆开表格
 * @param value 单元格内容
 */
function tableCell(value: string): string {
	return stripVTControlCharacters(value).replaceAll("\\", "\\\\").replaceAll("|", "\\|").replace(/\r\n?|\n/gu, "<br>");
}

/**
 * 将单轮用例及其工具选择写为一行 Markdown
 * @param example 当前评估用例
 * @param selected 模型实际选择的工具集合
 * @param score 本条用例的工具选择得分
 */
function formatSelection(example: TEvalCase, selected: ReadonlySet<string>, score: number): string {
	const { target, data, taskId }: TEvalCase = example;
	const rule: string = target.category === "negative"
		? `禁用 ${target.forbiddenTools.map(codeSpan).join("、")}`
		: `预期 ${target.expectedTools.map(codeSpan).join("、")}`;
	const actual: string = selected.size === 0 ? "无" : [...selected].map(codeSpan).join("、");
	const cells: string[] = [
		codeSpan(taskId), categoryLabels[target.category], data.prompt, rule, actual, score.toFixed(2),
	];
	return `| ${cells.map(tableCell).join(" | ")} |\n`;
}

/**
 * 执行单轮工具选择，逐条写入报告后返回正确率
 * @param model 评估使用的语言模型
 * @param cases 当前套件校验过的用例
 * @param output 写报告和更新进度的接口
 */
export async function runLocalSingle(
	model: LanguageModel,
	cases: readonly TEvalCase[],
	output: ILocalSuiteOutput,
): Promise<string> {
	await output.write("| 用例 ID | 类别 | 用户请求 | 预期或禁用工具 | 实际选择 | 得分 |\n| --- | --- | --- | --- | --- | ---: |\n");
	let correct: number = 0;
	for (const example of cases) {
		output.beginCase(example.taskId);
		const selected: Set<string> = await selectTools(model, example.data.prompt, example.data.tools);
		const score: number = scoreSelection(example.target, selected);
		await output.write(formatSelection(example, selected, score));
		correct += score;
		output.completeCase();
	}

	return `工具选择正确率 ${(100 * correct / cases.length).toFixed(2)}%（${String(correct)}/${String(cases.length)}）`;
}
