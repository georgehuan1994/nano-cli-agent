import { z } from "zod";

const label: z.ZodString = z.string().trim().min(1).max(256).regex(/^[^\p{Cc}\p{Cf}]+$/u);
const digest: z.ZodString = z.string().regex(/^[a-f0-9]{64}$/u);

/**
 * 限制为可同时交给 PowerShell 和 Bash 的单个相对文件参数
 * @param path 用户或模型选择的目标
 */
function isFile(path: string): boolean {
	const parts: string[] = path.split(/[/\\]/u);
	for (const part of parts) {
		if (!/^[\p{L}\p{M}\p{N} ._@+-]+$/u.test(part) || /^\.git$/iu.test(part) ||
			/^[ ]|[ .]$/u.test(part) || /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/iu.test(part)) {
			return false;
		}
	}

	return true;
}

/**
 * 文件收据和补丁都使用相同的相对路径，保留有意义的文件名空格
 * @param path 用户输入的项目相对路径
 */
function localFile(path: string): string {
	return path.replaceAll("\\", "/").replace(/^\.\//u, "");
}

const file: z.ZodType<string> = z.string().min(1).max(384).transform(localFile).refine(isFile,
	"需要工作区内的相对文件路径");
const checkFields = {
	checkId: z.string().regex(/^[a-zA-Z0-9_.-]{1,64}$/u),
	kind: z.enum(["test", "eslint", "typescript", "diff", "cli"]),
	purpose: label,
	files: z.array(file).min(1).max(16),
	entry: file.optional(),
	assertions: z.array(label).max(16).optional(),
} satisfies z.ZodRawShape;

const checkSchema: z.ZodObject<typeof checkFields, z.core.$strict> = z.strictObject(checkFields);
export type TVerificationCheck = z.infer<typeof checkSchema>;

/**
 * 每种检查只允许它能判定的入口和断言
 * @param check 已校验的检查参数
 */
function validEntry(check: TVerificationCheck): boolean {
	if (check.kind === "test") {
		return check.entry !== undefined && /\.test\.[cm]?[jt]s$/u.test(check.entry);
	}

	if (check.kind === "cli") {
		return check.entry !== undefined && /\.[cm]?js$/u.test(check.entry);
	}

	return check.entry === undefined && check.assertions === undefined;
}

export const verificationCheckSchema: z.ZodType<TVerificationCheck> = checkSchema.refine(validEntry,
	"test 需要 .test.js 或 .test.ts 入口，cli 需要 JS 入口，仅两者允许指定 assertions");
const versionFields = {
	root: z.string().min(1),
	scope: digest,
	digest,
	complete: z.boolean(),
	reason: z.string().max(512).optional(),
} satisfies z.ZodRawShape;
export const verificationVersionSchema: z.ZodObject<typeof versionFields, z.core.$strict> =
	z.strictObject(versionFields);
export type TVerificationVersion = z.infer<typeof verificationVersionSchema>;

const diagnosticFields = {
	path: z.string().min(1).max(512),
	line: z.int().positive(),
	column: z.int().positive(),
	code: z.string().min(1).max(128),
	severity: z.enum(["warning", "error"]),
	message: z.string().min(1).max(512),
	origin: z.enum(["new", "existing", "unknown"]),
} satisfies z.ZodRawShape;
const diagnostic: z.ZodObject<typeof diagnosticFields, z.core.$strict> = z.strictObject(diagnosticFields);
export type TVerificationDiagnostic = z.infer<typeof diagnostic>;

const count: z.ZodNumber = z.int().nonnegative();
const testFields = {
	total: count, passed: count, failed: count, skipped: count, matched: z.array(label).max(16),
} satisfies z.ZodRawShape;
const tests: z.ZodObject<typeof testFields, z.core.$strict> = z.strictObject(testFields);

const evidenceFields = {
	check: verificationCheckSchema,
	before: verificationVersionSchema,
	after: verificationVersionSchema,
	state: z.enum(["passed", "failed", "blocked", "unverified", "running", "stale"]),
	reason: z.string().min(1).max(512),
	diagnostics: z.array(diagnostic).max(32),
	tests: tests.optional(),
	truncated: z.boolean(),
} satisfies z.ZodRawShape;
export const verificationEvidenceSchema: z.ZodObject<typeof evidenceFields, z.core.$strict> =
	z.strictObject(evidenceFields);
export type TVerificationEvidence = z.infer<typeof verificationEvidenceSchema>;
