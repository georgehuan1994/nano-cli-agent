import { parseTextPatch, type TTextPatch } from "../execution/patchText.js";
import { type TVerificationCheck, verificationCheckSchema } from "./verification.js";

export interface ICheckRequest {
	/** 本次输入明确选择的检查，按给定顺序串行执行 */
	readonly checks: readonly TVerificationCheck[];
	/** 用户是否授权一次仅限本次新增诊断的修正 */
	readonly fix: boolean;
}

const usage: string = "用法 /verify-change --test 路径 [--expect 用例名] [--file 相关文件] [--lint] [--types] " +
	"[--diff] [--cli 入口] [--fix] -- 任务。路径或名称有空格时用双引号，每种检查最多一次。";

interface ISelection {
	/** 实际检查的工具种类 */
	readonly kind: TVerificationCheck["kind"];
	/** 测试文件或 CLI 入口 */
	readonly entry?: string | undefined;
	/** 仅对测试或 CLI 指定明确断言 */
	readonly assertions: string[];
}

/**
 * 只从用户亲自发送的原稿解析本地流程，文件材料和模型回复永远不会触发它
 * @param prompt 用户原始文本
 * @param turnId 此次接纳生成的唯一轮次身份
 * @param planning 当前是否只允许读操作
 */
export function parseCheckRequest(prompt: string, turnId: string, planning: boolean): ICheckRequest | undefined {
	const prefix: RegExpExecArray | undefined = /^\s*\/verify-change(?=\s|$)/iu.exec(prompt) ?? undefined;
	if (prefix === undefined) {
		return undefined;
	}

	if (planning) {
		throw new Error("Plan 只读模式下无法启动 verify-change，请先退出规划。");
	}

	const files: Set<string> = new Set();
	const selections: Map<ISelection["kind"], ISelection> = new Map();
	const token: RegExp = /\s+(?:"(?<quoted>[^"\r\n]+)"|(?<plain>[^\s"]+))(?=\s|$)/uy;
	token.lastIndex = prefix[0].length;
	let last: ISelection | undefined;
	let fix: boolean = false;
	/** 按顺序消费一个参数，禁止将缺少值的选项吞成另一个选项 */
	function value(): string {
		const match: Record<string, string> | undefined = token.exec(prompt)?.groups;
		const text: string = match?.["quoted"] ?? match?.["plain"] ?? "";
		if (text === "" || text.startsWith("--")) {
			throw new Error(usage);
		}

		return text;
	}

	for (;;) {
		const flag: string | undefined = token.exec(prompt)?.groups?.["plain"];
		if (flag === "--") {
			break;
		}

		if (flag === "--fix" && !fix) {
			fix = true;
		} else if (flag === "--file") {
			files.add(value());
		} else if (flag === "--expect" && (last?.kind === "test" || last?.kind === "cli")) {
			last.assertions.push(value());
		} else {
			const kind: ISelection["kind"] | undefined = flag === "--test" ? "test" : flag === "--lint" ? "eslint"
				: flag === "--types" ? "typescript" : flag === "--diff" ? "diff" : flag === "--cli" ? "cli" : undefined;
			if (kind === undefined || selections.has(kind)) {
				throw new Error(usage);
			}

			last = { kind, assertions: [] };
			if (kind === "test" || kind === "cli") {
				const entry: string = value();
				last = { ...last, entry };
				files.add(entry);
			}

			selections.set(kind, last);
		}
	}

	const purpose: string = prompt.slice(token.lastIndex).trim().replace(/\s+/gu, " ").slice(0, 240);
	if (purpose === "" || selections.size === 0 || files.size === 0) {
		throw new Error(usage);
	}

	const checks: TVerificationCheck[] = [];
	for (const { kind, entry, assertions } of selections.values()) {
		const parsed: ReturnType<typeof verificationCheckSchema.safeParse> = verificationCheckSchema.safeParse({
			checkId: kind + "-" + turnId, kind, purpose, files: [...files],
			...(entry === undefined ? {} : { entry }), ...(assertions.length === 0 ? {} : { assertions }),
		});
		if (!parsed.success) {
			throw new Error("请检查入口与断言，限 16 个工作区相对路径，测试入口须为 .test.ts 或 .test.js 等文件。" + usage);
		}

		checks.push(parsed.data);
	}

	return { checks, fix };
}

/**
 * 自动修正仅允许更新本次已确认改动的目标，不接受命令、移动、删除或宿主提权
 * @param input 未经信任的工具参数
 * @param allowed 用户圈定范围内且发生本次写入的相对路径
 */
export function allowsCorrection(input: unknown, allowed: ReadonlySet<string>): boolean {
	if (!(input instanceof Object) || !("patch" in input) || typeof input.patch !== "string" || "hostReason" in input) {
		return false;
	}

	try {
		const edits: TTextPatch[] = parseTextPatch(input.patch);
		for (const edit of edits) {
			if (edit.kind !== "update" || edit.moveTo !== undefined || (process.platform !== "win32" &&
				edit.path.includes("\\")) ||
				!allowed.has(edit.path.replaceAll("\\", "/").replace(/^\.\//u, ""))) {
				return false;
			}
		}

		return edits.length > 0;
	} catch {
		return false;
	}
}
