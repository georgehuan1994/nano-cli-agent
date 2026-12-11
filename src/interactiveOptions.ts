import { realpathSync, statSync } from "node:fs";

import type { TWriteScope } from "./agent/execution/types.js";

export const INTERACTIVE_USAGE: string =
	"[-C <path>] [--profile <name>] [resume [id]] [--write-scope workspace|host]";
export const DOCTOR_USAGE: string = "[-C <path>] [--profile <name>] doctor [--check-gateway]";

export type TResumeRequest = "list" | {
	/** 要恢复的完整会话标识 */
	readonly id: string;
};

interface IDoctorOptions {
	/** 是否显式发出网关联通请求 */
	readonly checkGateway: boolean;
}

export interface IInteractiveOptions {
	/** 新执行会话采用的初始写入范围 */
	readonly writeScope: TWriteScope;
	/** 省略时在当前执行根新开会话 */
	readonly resume?: TResumeRequest;
	/** 相对原调用目录或绝对的执行目录 */
	readonly directory?: string;
	/** 启动命令指定的模型配置名称 */
	readonly profile?: string;
	/** 诊断模式及其网络检查开关 */
	readonly doctor?: IDoctorOptions;
}

/** 用同一份用法报告无法识别的交互参数 */
function invalidInteractiveArguments(): Error {
	return new Error(`用法为 nca ${INTERACTIVE_USAGE} 或 nca ${DOCTOR_USAGE}`);
}

/**
 * 解析交互入口的初始写入范围和恢复目标
 * @param args 交互命令行参数
 * @throws 参数不完整、重复或包含未知选项时拒绝启动
 */
export function parseInteractiveOptions(args: readonly string[]): IInteractiveOptions {
	const values: Map<string, string> = new Map();
	const positionals: string[] = [];
	let checkGateway: boolean = false;
	for (let index: number = 0; index < args.length; index++) {
		const key: string = args[index] ?? "";
		if (key === "--check-gateway" && !checkGateway) {
			checkGateway = true;
		} else if (key === "--write-scope" || key === "--profile" || key === "-C") {
			const value: string | undefined = args[index + 1];
			if (values.has(key) || value === undefined || value.trim() === "" || value.startsWith("-")) {
				throw invalidInteractiveArguments();
			}

			values.set(key, value);
			index++;
		} else if (!key.startsWith("-")) {
			positionals.push(key);
		} else {
			throw invalidInteractiveArguments();
		}
	}

	const writeScope: string = values.get("--write-scope") ?? "workspace";
	if (writeScope !== "workspace" && writeScope !== "host") {
		throw invalidInteractiveArguments();
	}

	const directory: string | undefined = values.get("-C");
	const profile: string | undefined = values.get("--profile");
	const options: IInteractiveOptions = { writeScope, ...(directory === undefined ? {} : { directory }),
		...(profile === undefined ? {} : { profile }) };
	const [command, id]: string[] = positionals;
	if (command === "doctor" && positionals.length === 1 && !values.has("--write-scope")) {
		return { ...options, doctor: { checkGateway } };
	}

	if (checkGateway) {
		throw invalidInteractiveArguments();
	}

	if (positionals.length === 0) {
		return options;
	}

	if (command !== "resume" || positionals.length > 2 ||
		(id !== undefined && (id === "" || /\s/u.test(id)))) {
		throw invalidInteractiveArguments();
	}

	return { ...options, resume: id === undefined ? "list" : { id } };
}

/**
 * 启动时将当前目录转换为会话固定的真实路径
 * @param cwd 启动交互 CLI 时的工作目录
 * @throws 路径无法解析或解析结果不是目录时拒绝启动
 */
export function resolveWorkspaceRoot(cwd: string): string {
	const root: string = realpathSync.native(cwd);
	if (!statSync(root).isDirectory()) {
		throw new Error("工作区必须是可访问的目录。");
	}

	return root;
}
