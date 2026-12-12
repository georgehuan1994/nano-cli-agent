import type { ESLint } from "eslint";

/**
 * 只向执行日志交付定位和规则证据，移除 ESLint JSON 默认附带的完整源码及修复内容
 * @param results ESLint 针对所选文件返回的报告
 */
export default function format(results: ESLint.LintResult[]): string {
	/**
	 * 保留每条诊断的定位和稳定内容
	 * @param issue ESLint 使用的单条消息
	 */
	function diagnostic(issue: ESLint.LintResult["messages"][number]): object {
		const { ruleId, severity, message, line, column, fatal }: typeof issue = issue;
		return { ruleId, severity, message, line, column, fatal };
	}

	/**
	 * 将通过检查的空报告与缺失目标区分开
	 * @param result 对应单个文件的报告
	 */
	function file(result: ESLint.LintResult): object {
		return { filePath: result.filePath, messages: result.messages.map(diagnostic) };
	}

	return JSON.stringify(results.map(file));
}
