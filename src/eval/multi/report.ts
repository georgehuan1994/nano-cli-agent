import { stripVTControlCharacters } from "node:util";

import type { ModelMessage } from "ai";

import { codeSpan, markdownText } from "../markdown.js";
import type { TMultiturnCase, TMultiturnInput, TMultiturnTarget } from "./cases.js";
import type { IMultiturnResult } from "./executor.js";
import type { IOperationOrderMatch, IToolCallEfficiency, TJudgeResult } from "./scoring.js";
import type { IWorkspaceOperation } from "./workspace.js";

const categoryLabels = {
	"task-completion": "新会话",
	"conversation-continuation": "接续对话",
	negative: "禁用工具检查",
} satisfies Record<TMultiturnTarget["category"], string>;

const averageFormat: Intl.NumberFormat = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 1 });

export interface IMultiturnTotals {
	/** 各条用例按顺序匹配成功操作的比例之和 */
	orderRatioSum: number;
	/** 各条用例工具调用效率得分之和 */
	efficiencyScoreSum: number;
	/** 各条用例的十分制裁判评分之和 */
	qualityScoreSum: number;
	/** 至少设有一种禁用工具的用例数 */
	restrictedCases: number;
	/** 调用过禁用工具的用例数 */
	violations: number;
}

/**
 * 将连续调用同一工具的记录合并显示，保留跨工具的先后顺序
 * @param order 模型实际发出的工具调用序列
 */
function formatToolCalls(order: readonly string[]): string {
	const groups: string[] = [];
	let count: number = 0;
	for (const [index, name] of order.entries()) {
		count++;
		if (name !== order[index + 1]) {
			groups.push(count === 1 ? codeSpan(name) : `${codeSpan(name)} ×${String(count)}`);
			count = 0;
		}
	}

	return groups.length === 0 ? "无" : groups.join(" → ");
}

/**
 * 在报告中同时展示操作类型与规范化后的路径
 * @param operation 模拟工作区中的规范操作及其目标
 */
function formatOperation(operation: IWorkspaceOperation): string {
	const { kind, path, value }: IWorkspaceOperation = operation;
	const detail: string = (kind === "search" || kind === "test") && value !== undefined
		? `, ${JSON.stringify(value)}` : "";
	return codeSpan(`${kind}(${path}${detail})`);
}

/**
 * 用代码块原样展示诊断信息，围栏长度须大于内容中的连续反引号
 * @param value 实际参数、工具响应或结构化消息内容
 */
function formatValue(value: unknown): string {
	if (value === undefined) {
		return codeSpan("undefined");
	}

	const text: string = typeof value === "string" && value !== "" ? value : JSON.stringify(value, undefined, 2);
	const clean: string = stripVTControlCharacters(text).replace(/\r\n?/gu, "\n");
	let length: number = 3;
	for (const [ticks] of clean.matchAll(/`+/gu)) {
		length = Math.max(length, ticks.length + 1);
	}

	const fence: string = "`".repeat(length);
	return `${fence}\n${clean}\n${fence}`;
}

/**
 * 按裁判收到的顺序呈现起始消息和每一步实际执行记录
 * @param input 用例的初始提问或预填对话
 * @param steps 包含每次工具调用及结果的执行记录
 */
function formatTrace(input: TMultiturnInput, steps: IMultiturnResult["steps"]): string {
	const messages: ModelMessage[] = input.messages ?? [{ role: "user", content: input.prompt }];
	const sections: string[] = ["<details>\n<summary>对话与工具记录</summary>", "##### 起始对话"];
	for (const { role, content } of messages) {
		sections.push(`**${role}**`, formatValue(content));
	}

	sections.push(`##### 执行步骤（${String(steps.length)} 步）`);
	for (const [index, { text, toolCalls, toolResults }] of steps.entries()) {
		sections.push(`**步骤 ${String(index + 1)}**`);
		if (text !== "") {
			sections.push(formatValue(text));
		}

		for (const { toolName, toolCallId, args } of toolCalls) {
			sections.push(`调用 ${codeSpan(toolName)} · ID ${codeSpan(toolCallId)} · 参数`, formatValue(args));
		}

		for (const { toolName, toolCallId, result, error } of toolResults) {
			const outcome: string = error === undefined ? "返回" : "错误";
			sections.push(`${outcome} ${codeSpan(toolName)} · ID ${codeSpan(toolCallId)}`, formatValue(error ?? result));
		}
	}

	sections.push("</details>");
	return sections.join("\n\n");
}

/**
 * 说明本条用例是否调用了禁用工具
 * @param forbidden 用例要求避开的工具
 * @param used 实际命中的禁用工具
 */
function formatForbiddenTools(forbidden: readonly string[], used: readonly string[]): string {
	if (forbidden.length === 0) {
		return "本例未设置";
	}

	return used.length === 0 ? `已避开 ${forbidden.map(codeSpan).join("、")}` : `违规调用 ${used.map(codeSpan).join("、")}`;
}

/**
 * 生成当前用例的编号、标识和用户任务标题
 * @param example 当前多轮评估用例
 * @param position 从 1 开始的当前用例序号
 * @param caseCount 套件中的用例数
 */
export function formatCaseHeader(example: TMultiturnCase, position: number, caseCount: number): string {
	const positionLabel: string = `${String(position)}/${String(caseCount)}`;
	const task: string = stripVTControlCharacters(example.target.originalTask).replace(/\s+/gu, " ").trim();
	return `### ${positionLabel} · ${codeSpan(example.taskId)} · ${task}\n\n`;
}

/**
 * 对照预期路径展示成功操作、实际工具调用及 Agent 的完整回复
 * @param example 提供起始对话、预期顺序和禁用工具的用例
 * @param result Agent 实际执行的结果
 * @param order 评分器按顺序匹配的成功操作数及比例
 * @param efficiency 工具调用总数、失败次数及效率得分
 * @param forbiddenUsed 实际命中的禁用工具
 */
export function formatExecution(
	example: TMultiturnCase,
	result: IMultiturnResult,
	order: IOperationOrderMatch,
	efficiency: IToolCallEfficiency,
	forbiddenUsed: readonly string[],
): string {
	const { data, target }: TMultiturnCase = example;
	const expectedOperations: string = target.expectedOperations.map(formatOperation).join(" → ");
	const successfulOperations: string = result.successfulOperations.map(formatOperation).join(" → ");
	const expectation: string = order.expected === 0
		? "本例未设置"
		: `${expectedOperations}（按序匹配 ${String(order.matched)}/${String(order.expected)}）`;
	const { total, failed, score }: IToolCallEfficiency = efficiency;
	const callCounts: string = `共 ${String(total)} 次，命中 ${String(order.matched)} 次，失败 ${String(failed)} 次`;
	return [
		`- 场景：${categoryLabels[target.category]}`,
		`- 预期操作：${expectation}`,
		`- 成功操作：${successfulOperations === "" ? "无" : successfulOperations}`,
		`- 实际调用：${formatToolCalls(result.toolCallOrder)}`,
		`- 工具调用效率：${averageFormat.format(100 * score)}%（${callCounts}）`,
		`- 禁用工具：${formatForbiddenTools(target.forbiddenTools ?? [], forbiddenUsed)}`,
		"",
		"#### 最终回复",
		"",
		markdownText(result.text, "（无最终回复）"),
		"",
		formatTrace(data, result.steps),
		"",
		"",
	].join("\n");
}

/**
 * 展示裁判给出的十分制评分和完整评语
 * @param quality 裁判对最终回复的评分结果
 */
export function formatJudgment(quality: TJudgeResult): string {
	return `#### 裁判评语（回复质量 ${String(quality.score)}/10）\n\n${markdownText(quality.reason, "（无裁判评语）")}\n\n`;
}

/**
 * 展示多轮套件的平均匹配率、平均调用效率、禁用工具违规数和回复均分
 * @param totals 已完成用例的评分累计值
 * @param caseCount 套件中参与平均的用例数
 */
export function formatSummary(totals: IMultiturnTotals, caseCount: number): string {
	const restrictedSummary: string = totals.restrictedCases === 0
		? "所有用例均未设置"
		: `${String(totals.violations)}/${String(totals.restrictedCases)} 条受限用例违规`;
	return [
		`- 操作顺序：平均匹配率 ${averageFormat.format(100 * totals.orderRatioSum / caseCount)}%`,
		`- 工具调用效率：平均 ${averageFormat.format(100 * totals.efficiencyScoreSum / caseCount)}%`,
		`- 禁用工具：${restrictedSummary}`,
		`- 回复质量：平均 ${averageFormat.format(totals.qualityScoreSum / caseCount)}/10`,
	].join("\n");
}
