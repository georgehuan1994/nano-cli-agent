import { relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { LanguageModel } from "ai";

import { SCORING_VERSIONS, type TEvalSuite, type TSingleSuite } from "./dataset.js";
import { type ILocalSuiteOutput, isCI } from "./localOutput.js";
import { formatReportHeader, formatRunSummary, type ILocalReport, openLocalReport } from "./localReport.js";
import { codeSpan, markdownText } from "./markdown.js";
import { loadMultiCases, type TMultiturnCase } from "./multi/cases.js";
import { runLocalMultiturn } from "./multi/runLocal.js";
import { createSuiteProgress, type ISuiteProgress } from "./progress.js";
import { loadSingleCases, type TEvalCase } from "./single/cases.js";
import { runLocalSingle } from "./single/runLocal.js";

const reportDirectory: string = fileURLToPath(new URL("../../evals/reports/", import.meta.url));

export interface ILocalEvaluationOptions {
	/** 写入报告的模型名 */
	modelName: string;
	/** 指定报告存放目录，默认使用项目内的 evals/reports */
	reportDirectory?: string;
	/** 接收进度行的流，默认使用进程的 stderr */
	stderr?: NodeJS.WriteStream;
	/** 控制原地刷新，默认依据终端和 CI 环境判断 */
	interactive?: boolean;
}

/** 错误原因已写入报告，CLI 只需设置退出状态 */
export class ReportedEvaluationError extends Error {}

type TLoadedSuite = {
	/** 包含对话执行和回复评分的套件 */
	name: "agent-multiturn";
	/** 保持数据集顺序的多轮用例 */
	cases: TMultiturnCase[];
} | {
	/** 单轮工具选择套件 */
	name: TSingleSuite;
	/** 保持数据集顺序的单轮用例 */
	cases: TEvalCase[];
};

/**
 * 加载本地套件的用例，同时保留对应执行器需要的类型
 * @param name 本次请求的套件名
 */
function loadSuite(name: TEvalSuite): TLoadedSuite {
	return name === "agent-multiturn" ? { name, cases: loadMultiCases() } : { name, cases: loadSingleCases(name) };
}

/**
 * 在同一份报告中运行一套用例，记录出错时的具体用例及阶段
 * @param suite 已加载的套件及用例
 * @param model 模型调用和回复评分使用的模型
 * @param report 本次运行的报告文件
 * @param progress 当前套件的终端进度条
 */
async function runSuite(
	suite: TLoadedSuite,
	model: LanguageModel,
	report: ILocalReport,
	progress: ISuiteProgress,
): Promise<string> {
	let currentCase: string = suite.name;
	let stage: string = "准备套件";
	const output: ILocalSuiteOutput = {
		/**
		 * 标记开始执行的用例
		 * @param taskId 数据集内的用例标识
		 */
		beginCase(taskId: string): void {
			currentCase = taskId;
			stage = "任务执行";
		},
		/** 标记 Agent 的完整执行记录已经写入报告 */
		beginJudgment(): void {
			stage = "裁判评分";
		},
		/**
		 * 顺序写入 Markdown 内容
		 * @param markdown 需要追加的报告片段
		 */
		async write(markdown: string): Promise<void> {
			try {
				await report.file.writeFile(markdown, "utf8");
			} catch (error) {
				stage = "写入报告";
				throw error;
			}
		},
		/** 当前用例的全部评分已落盘，可以刷新进度条 */
		completeCase(): void {
			progress.advance();
		},
	};
	await output.write(`\n## ${suite.name}\n\n评分契约 ${codeSpan(SCORING_VERSIONS[suite.name])}\n\n`);
	try {
		return suite.name === "agent-multiturn"
			? await runLocalMultiturn(model, suite.cases, output)
			: await runLocalSingle(model, suite.cases, output);
	} catch (error) {
		const reason: string = error instanceof Error ? error.message : String(error);
		await output.write([
			"\n## 评估中止",
			"",
			`- **套件** ${codeSpan(suite.name)}`,
			`- **用例** ${codeSpan(currentCase)}`,
			`- **阶段** ${stage}`,
			"",
			markdownText(reason, "评估失败"),
			"",
		].join("\n"));
		throw new ReportedEvaluationError(reason, { cause: error });
	}
}

/**
 * 将本次请求的所有套件写入同一份报告，并在终端逐套显示进度
 * @param suites 按执行顺序排列的套件
 * @param model 评估使用的语言模型
 * @param options 模型名、报告目录和进度输出设置
 * @returns 生成的 Markdown 报告绝对路径
 */
export async function runLocalEvaluation(
	suites: readonly TEvalSuite[],
	model: LanguageModel,
	options: ILocalEvaluationOptions,
): Promise<string> {
	const loaded: TLoadedSuite[] = suites.map(loadSuite);
	const stream: NodeJS.WriteStream = options.stderr ?? process.stderr;
	const interactive: boolean = options.interactive ?? (stream.isTTY && !isCI(process.env));
	const startedAt: Date = new Date();
	const directory: string = resolve(options.reportDirectory ?? reportDirectory);
	const report: ILocalReport = await openLocalReport(directory, suites, startedAt);
	const displayPath: string = relative(process.cwd(), report.path);
	const summaries: string[] = [];
	try {
		await report.file.writeFile(formatReportHeader(suites, options.modelName, startedAt), "utf8");
		for (const [index, suite] of loaded.entries()) {
			const last: boolean = index === loaded.length - 1;
			const progress: ISuiteProgress = createSuiteProgress(suite.name, suite.cases.length, stream, interactive);
			try {
				const summary: string = await runSuite(suite, model, report, progress);
				summaries.push(`### ${suite.name}\n\n${summary.trimEnd()}`);
				if (last) {
					await report.file.writeFile(formatRunSummary(summaries), "utf8");
				}
			} catch (error) {
				progress.finish(displayPath, true);
				// 只汇总已完成的套件，当前套件的逐题明细已写入报告
				if (error instanceof ReportedEvaluationError) {
					await report.file.writeFile(formatRunSummary(summaries), "utf8");
				}

				throw error;
			}

			progress.finish(last ? displayPath : undefined);
		}
	} finally {
		await report.file.close();
	}

	return report.path;
}
