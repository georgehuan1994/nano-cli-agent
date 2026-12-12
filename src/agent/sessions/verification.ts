import { basename, isAbsolute, relative, resolve } from "node:path";

import { z } from "zod";

import type { IExecutionReport, TExecutionResult } from "../execution/types.js";
import type {
	TVerificationCheck, TVerificationDiagnostic, TVerificationEvidence, TVerificationVersion,
} from "./verificationTypes.js";

export {
	type TVerificationCheck, type TVerificationDiagnostic, type TVerificationEvidence, type TVerificationVersion,
	verificationCheckSchema, verificationEvidenceSchema, verificationVersionSchema,
} from "./verificationTypes.js";
export { verificationCommand, verificationVersion } from "./verificationVersion.js";

type TOutcome = Pick<TVerificationEvidence, "state" | "reason" | "tests">;
const caseFields = {
	file: z.string(), line: z.int().positive(), column: z.int().positive(), name: z.string(),
	state: z.enum(["passed", "failed", "skipped"]), message: z.string().optional(),
} satisfies z.ZodRawShape;
const blockedTest: RegExp =
	/^(?:spawn\b|EACCES\b|EPERM\b|Cannot find (?:module|package)\b|TypeScript .*not supported)/iu;
const testCase: z.ZodObject<typeof caseFields, z.core.$strict> = z.strictObject(caseFields);
const collection: z.ZodType<{
	/** 已结算用例总数 */
	collected: number;
}> = z.strictObject({ collected: z.int().nonnegative() });
const lintFields = {
	filePath: z.string(),
	messages: z.array(z.object({
		ruleId: z.string().nullable(), severity: z.union([z.literal(1), z.literal(2)]),
		message: z.string(), line: z.int().positive().optional(), column: z.int().positive().optional(),
		fatal: z.boolean().optional(),
	})),
} satisfies z.ZodRawShape;
const lintFiles: z.ZodArray<z.ZodObject<typeof lintFields>> = z.array(z.object(lintFields));

/**
 * 诊断和自动反馈中只能出现有界、不可控制终端的文本
 * @param text 工具输出中的单项内容
 */
function summary(text: string): string {
	const safe: string = text.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim().slice(0, 512).replace(/[\ud800-\udbff]$/u, "");
	return safe === "" ? "无详情" : safe;
}

/**
 * 所有诊断都转成相同的相对路径，避免依赖行号或分隔符来判断是否新增
 * @param root 本次检查实际工作区
 * @param file 检查输出中的文件路径
 */
function normalized(root: string, file: string): string {
	const path: string = relative(root, resolve(root, file.replaceAll("\\", "/"))).replaceAll("\\", "/");
	if (path === "" || path === ".." || path.startsWith("../") || isAbsolute(path) || path.length > 512 ||
		/[\p{Cc}\p{Cf}]/u.test(path)) {
		throw new Error("报告包含无法核验的路径");
	}

	return process.platform === "win32" ? path.toLowerCase() : path;
}

/**
 * 不接受测试文件 stdout 的 TAP 声明，只解读 Nano reporter 的用例事件和结束计数
 * @param check 测试文件及必须真正执行的用例名
 * @param root 测试启动的工作区根
 * @param output 完整 reporter 标准输出
 * @param issues 保存实际失败的用例、位置与原因
 */
function testOutcome(
	check: TVerificationCheck, root: string, output: string, issues: TVerificationDiagnostic[],
): TOutcome {
	const lines: string[] = output.trim().split(/\r?\n/u);
	const total: number = collection.parse(JSON.parse(lines.pop() ?? "")).collected;
	if (lines.length !== total) {
		throw new Error("用例数量与记录不符");
	}

	const file: string = normalized(root, check.entry ?? "");
	const names: Set<string> = new Set();
	let passed: number = 0;
	let skipped: number = 0;
	for (const line of lines) {
		const item: z.infer<typeof testCase> = testCase.parse(JSON.parse(line));
		const path: string = normalized(root, item.file);
		if (path !== file) {
			throw new Error("用例来自其他测试文件");
		}

		if (item.state === "passed") {
			passed++;
			names.add(item.name);
		} else if (item.state === "skipped") {
			skipped++;
		} else {
			if (item.message !== undefined && blockedTest.test(item.message) &&
				(item.name === basename(path) || /^(?:spawn|EPERM|EACCES)\b/iu.test(item.message))) {
				return { state: "blocked", reason: summary("测试入口或依赖不可用 · " + item.message) };
			}

			issues.push({ path, line: item.line, column: item.column, code: "node:test", severity: "error",
				message: summary(item.name + " · " + (item.message ?? "断言失败")), origin: "unknown" });
		}
	}

	const assertions: readonly string[] = check.assertions ?? [];
	const matched: string[] = assertions.filter(names.has.bind(names));
	const tests: NonNullable<TVerificationEvidence["tests"]> = {
		total, passed, skipped, failed: total - passed - skipped, matched,
	};
	if (tests.failed > 0) {
		return { state: "failed", reason: "存在实际失败的测试用例", tests };
	}

	if (passed === 0 || matched.length < assertions.length) {
		return { state: "unverified", reason: passed === 0 ? "未收集到实际通过的测试，可能为空或全部跳过" :
			"未命中全部必需用例，请核对完整用例名和跳过条件", tests };
	}

	return { state: "passed", reason: "目标测试实际通过 " + String(passed) + " 项", tests };
}

/**
 * 解读紧凑的 ESLint JSON 报告，要求每个目标都有可验证的结果
 * @param check 定向检查的文件列表
 * @param root 解析报告中绝对路径时采用的实际工作区
 * @param output ESLint formatter 的完整输出
 * @param issues 按检查顺序保留语法错误和规则诊断
 */
function lintOutcome(
	check: TVerificationCheck, root: string, output: string, issues: TVerificationDiagnostic[],
): TOutcome {
	const expected: Set<string> = new Set();
	for (const file of check.files) {
		expected.add(normalized(root, file));
	}

	for (const item of lintFiles.parse(JSON.parse(output))) {
		const path: string = normalized(root, item.filePath);
		if (!expected.delete(path)) {
			throw new Error("ESLint 报告与范围不匹配");
		}

		for (const issue of item.messages) {
			if (issue.line === undefined) {
				return { state: "blocked", reason: "ESLint 未检查目标，可能被忽略或缺少配置" };
			}

			issues.push({ path, line: issue.line, column: issue.column ?? 1,
				code: summary(issue.ruleId ?? "eslint:parse").slice(0, 128), severity: issue.severity === 1 ?
					"warning" : "error", message: summary(issue.message), origin: "unknown" });
		}
	}

	if (expected.size !== 0) {
		return { state: "unverified", reason: "ESLint 报告缺少部分目标" };
	}

	return issues.length === 0 ? { state: "passed", reason: "目标文件 ESLint 零错误和警告" } :
			{ state: "failed", reason: "ESLint 存在错误或警告" };
}

/**
 * 从禁用彩色输出的编译器结果提取定位，续行只作为原始收据保留
 * @param root 启动 tsc 的工作区
 * @param output 编译器输出
 * @param issues 保存类型错误和稳定错误码
 */
function typeOutcome(root: string, output: string, issues: TVerificationDiagnostic[]): TOutcome {
	for (const text of output.split(/\r?\n/u)) {
		if (text.trim() === "" || (issues.length > 0 && /^\s/u.test(text))) {
			continue;
		}

		const pattern: RegExp =
			/^(?<path>.+)\((?<row>\d+),(?<column>\d+)\): (?<severity>error|warning) (?<code>TS\d+): (?<message>.+)$/u;
		const match: Record<string, string> | undefined = text.match(pattern)?.groups;
		if (match === undefined || !Number.isSafeInteger(Number(match["row"])) || Number(match["row"]) < 1 ||
			!Number.isSafeInteger(Number(match["column"])) || Number(match["column"]) < 1) {
			return { state: "blocked", reason: summary("TypeScript 未生成可定位的诊断 · " + text) };
		}

		const { path: file, row, column, severity, code, message }: Record<string, string> = match;
		issues.push({ path: normalized(root, file ?? ""), line: Number(row), column: Number(column),
			severity: severity === "error" ? "error" : "warning", code: code ?? "TS",
			message: summary(message ?? ""), origin: "unknown" });
	}

	return issues.length === 0 ? { state: "passed", reason: "TypeScript 检查未报告错误" } :
			{ state: "failed", reason: "TypeScript 存在诊断" };
}

/**
 * 按目标独立验证报告覆盖范围，退出码由调用方统一复核
 * @param check 要求覆盖的入口与断言
 * @param root 当前运行目录
 * @param report 带有完整日志的最终作业收据
 * @param issues 保存本轮实际解析出的诊断
 */
function inspectReport(
	check: TVerificationCheck, root: string, report: IExecutionReport, issues: TVerificationDiagnostic[],
): TOutcome {
	let output: string = "";
	let errors: string = "";
	for (const chunk of report.output.chunks) {
		if (chunk.channel === "stdout") {
			output += chunk.text;
		} else {
			errors += chunk.text;
		}
	}

	if (report.exitCode !== 0 && /ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|Cannot find module|not recognized|not found/iu
		.test(errors)) {
		return { state: "blocked", reason: summary("入口或依赖不可用 · " + errors) };
	}

	if (check.kind === "test") {
		return testOutcome(check, root, output, issues);
	}

	if (check.kind === "eslint") {
		return lintOutcome(check, root, output, issues);
	}

	if (check.kind === "typescript") {
		return typeOutcome(root, output + "\n" + errors, issues);
	}

	if (check.kind === "diff") {
		return report.exitCode === 0 ? { state: "passed", reason: "指定路径的 git diff --check 通过" } :
				{ state: "failed", reason: summary(output === "" ? errors : output) };
	}

	if (output.trim() === "") {
		return { state: "unverified", reason: "入口没有返回帮助内容" };
	}

	for (const expected of check.assertions ?? []) {
		if (!output.includes(expected)) {
			return { state: "failed", reason: "CLI 帮助缺少预期内容 · " + expected };
		}
	}

	return { state: "passed", reason: "指定 CLI 的 --help 输出符合预期" };
}

/**
 * 每个旧错误最多使用一次，优先匹配位置最接近的相同诊断
 * @param current 本次诊断
 * @param baseline 与本次检查同一工作区、配置和入口的基线
 */
function compareDiagnostics(
	current: readonly TVerificationDiagnostic[], baseline: TVerificationEvidence,
): TVerificationDiagnostic[] {
	const matched: Set<number> = new Set();
	const uncertain: Set<number> = new Set();
	// 先为旧诊断找最近位置，不能让本次新增在文件开头的同名问题抢走旧记录
	for (const prior of baseline.diagnostics) {
		const nearest: number[] = [];
		let distance: number = Infinity;
		for (const [index, issue] of current.entries()) {
			if (matched.has(index) || prior.path !== issue.path || prior.code !== issue.code ||
				prior.severity !== issue.severity || prior.message !== issue.message) {
				continue;
			}

			const delta: number = Math.abs(prior.line - issue.line) * 1_000 + Math.abs(prior.column - issue.column);
			if (delta < distance) {
				nearest.length = 0;
				distance = delta;
			}

			if (delta === distance) {
				nearest.push(index);
			}
		}

		for (const index of nearest) {
			if (nearest.length === 1) {
				matched.add(index);
			} else {
				// 两处同一诊断与旧位置同距时不自动修正任意一处
				uncertain.add(index);
			}
		}
	}

	const result: TVerificationDiagnostic[] = [];
	for (const [index, issue] of current.entries()) {
		const origin: TVerificationDiagnostic["origin"] = matched.has(index) ? "existing" :
			uncertain.has(index) ? "unknown" : "new";
		result.push({ ...issue, origin });
	}

	return result;
}

/**
 * 只接受实际执行结算，未正常退出或覆盖不足时保留可复验的原因
 * @param check 用户选择的检查及实际覆盖路径
 * @param before 派发前的版本
 * @param after 结算后重新核对的版本
 * @param result 执行层交付的真实结果
 * @param baseline 修改前执行相同检查得到的收据
 */
export function verificationEvidence(
	check: TVerificationCheck, before: TVerificationVersion, after: TVerificationVersion,
	result: TExecutionResult, baseline?: TVerificationEvidence,
): TVerificationEvidence {
	const base: TVerificationEvidence = { check, before, after, state: "blocked", reason: "当前环境无法检查",
		diagnostics: [], truncated: false };
	if (!before.complete || !after.complete) {
		return { ...base, reason: before.reason ?? after.reason ?? "缺少完整版本" };
	}

	if (before.root !== after.root || before.scope !== after.scope || before.digest !== after.digest) {
		return { ...base, state: "stale", reason: "检查期间文件、配置或工作树已变化" };
	}

	if (result.status === "running" || result.status === "stopping") {
		return { ...base, state: "running", reason: "作业尚未结算" };
	}

	if (result.status !== "exited" || result.exitCode === undefined) {
		return { ...base, reason: summary(result.status + " · " + (result.message ?? "缺少实际退出码")) };
	}

	if (relative(before.root, result.cwd) !== "" || result.inputMode !== "none" || result.scope !== "workspace") {
		return { ...base, state: "unverified", reason: "作业工作目录、权限或输入模式与检查入口不符" };
	}

	const { output }: IExecutionReport = result;
	if (result.startCursor !== 0 || output.startCursor !== 0 || output.expired || output.truncated ||
		output.nextCursor !== result.endCursor || output.endCursor !== result.endCursor) {
		return { ...base, state: result.exitCode === 0 ? "unverified" : "failed", truncated: true,
			reason: "作业输出不完整，请缩小检查范围后复验" };
	}

	let outcome: TOutcome;
	const issues: TVerificationDiagnostic[] = [];
	try {
		outcome = inspectReport(check, before.root, result, issues);
	} catch {
		return { ...base, state: result.exitCode === 0 ? "unverified" : "blocked", reason: "缺少可核验的完整报告" };
	}

	if (result.exitCode !== 0 && outcome.state !== "blocked" && outcome.state !== "failed") {
		return { ...base, ...outcome, state: "failed", reason: "检查退出码 " + String(result.exitCode) };
	}

	const truncated: boolean = issues.length > 32;
	const comparable: boolean = baseline !== undefined && baseline.before.complete && baseline.after.complete &&
		!baseline.truncated && baseline.before.digest === baseline.after.digest &&
		(baseline.state === "passed" || (baseline.state === "failed" && baseline.diagnostics.length > 0)) &&
		baseline.after.root === before.root && baseline.after.scope === before.scope &&
		baseline.check.checkId === check.checkId && baseline.check.kind === check.kind;
	const selected: TVerificationDiagnostic[] = issues.slice(0, 32);
	const diagnostics: TVerificationDiagnostic[] = comparable && baseline !== undefined && outcome.state === "failed"
		? compareDiagnostics(selected, baseline) : selected;
	return { ...base, ...outcome, diagnostics, truncated };
}

/**
 * 复查时只标记旧尝试失效，不允许因文件再次相同而自动恢复历史通过
 * @param evidence 历史检查及其当时的版本
 * @param current 用户复查或再次变更时重新读取的现场
 */
export function refreshVerification(
	evidence: TVerificationEvidence, current: TVerificationVersion,
): TVerificationEvidence {
	if (!evidence.before.complete || !evidence.after.complete || evidence.state === "stale") {
		return evidence;
	}

	if (!current.complete || current.root !== evidence.after.root || current.scope !== evidence.after.scope ||
		current.digest !== evidence.after.digest) {
		return { ...evidence, state: "stale", reason: "验收依据已变化或无法核实，需重新检查" };
	}

	return evidence;
}
