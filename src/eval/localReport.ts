import { type FileHandle, mkdir, open } from "node:fs/promises";
import { join } from "node:path";

import { EVAL_SUITES, type TEvalSuite } from "./dataset.js";
import { codeSpan } from "./markdown.js";

export interface ILocalReport {
	/** 独占创建的报告文件绝对路径 */
	path: string;
	/** 依次追加本次运行的 Markdown 内容 */
	file: FileHandle;
}

/**
 * 将同一开始时刻格式化为带 UTC+8 偏移的报告时间
 * @param startedAt 本次运行的实际开始时间
 * @param target 时间用于文件名还是报告头
 */
function formatReportTime(startedAt: Date, target: "filename" | "header"): string {
	// 按固定偏移取得当地日期和时间，去掉 ISO 字符串末尾的 UTC 标记
	const wallTime: string = new Date(startedAt.getTime() + 8 * 60 * 60 * 1000).toISOString().slice(0, -1);
	return target === "filename" ? `${wallTime.replaceAll(":", "-")}+0800` : `${wallTime}+08:00`;
}

/**
 * 在报告目录独占创建文件，同一毫秒的多次运行用序号区分
 * @param directory 报告存放目录的绝对路径
 * @param suites 本次运行的套件列表
 * @param startedAt 本次运行的开始时间
 */
export async function openLocalReport(
	directory: string,
	suites: readonly TEvalSuite[],
	startedAt: Date,
): Promise<ILocalReport> {
	await mkdir(directory, { recursive: true });
	const scope: string = suites.length === EVAL_SUITES.length ? "all" : suites.join("+");
	const stem: string = `${formatReportTime(startedAt, "filename")}-${scope}`;
	for (let attempt: number = 0; ; attempt++) {
		const suffix: string = attempt === 0 ? "" : `-${String(attempt)}`;
		const path: string = join(directory, `${stem}${suffix}.md`);
		try {
			return { path, file: await open(path, "wx") };
		} catch (error) {
			if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) {
				throw error;
			}
		}
	}
}

/**
 * 为每个套件生成报告内的跳转链接
 * @param suite 已注册的套件名
 */
function suiteLink(suite: TEvalSuite): string {
	return `[${suite}](#${suite})`;
}

/**
 * 显示本次运行信息和章节导航
 * @param suites 本次运行的套件
 * @param modelName 执行评估的模型名
 * @param startedAt 本次运行的开始时间
 */
export function formatReportHeader(suites: readonly TEvalSuite[], modelName: string, startedAt: Date): string {
	return [
		"# 本地评估报告",
		"",
		`- **模型** ${codeSpan(modelName)}`,
		`- **开始时间** ${formatReportTime(startedAt, "header")}`,
		`- **评估套件** ${suites.map(suiteLink).join(" · ")}`,
		"- [汇总](#eval-summary)",
		"",
	].join("\n");
}

/**
 * 汇集已完成套件的统计结果
 * @param summaries 已完成套件的小节和对应指标
 */
export function formatRunSummary(summaries: readonly string[]): string {
	const body: string = summaries.length === 0 ? "尚无已完成的套件。" : summaries.join("\n\n");
	return `\n<a id="eval-summary"></a>\n\n## 汇总\n\n${body}\n`;
}
