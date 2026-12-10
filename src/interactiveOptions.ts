import { realpathSync, statSync } from "node:fs";

import type { TWriteScope } from "./agent/execution/types.js";

export const INTERACTIVE_USAGE: string = "[resume [id]] [--write-scope workspace|host]";

export type TResumeRequest = "list" | {
	/** 要恢复的完整会话标识 */
	readonly id: string;
};

export interface IInteractiveOptions {
	/** 新执行会话采用的初始写入范围 */
	readonly writeScope: TWriteScope;
	/** 省略时在当前执行根新开会话 */
	readonly resume?: TResumeRequest;
}

/** 用同一份用法报告无法识别的交互参数 */
function invalidInteractiveArguments(): Error {
	return new Error(`交互模式用法为 nca ${INTERACTIVE_USAGE}`);
}

/**
 * 解析交互入口的初始写入范围和恢复目标
 * @param args 交互命令行参数
 * @throws 参数不完整、重复或包含未知选项时拒绝启动
 */
export function parseInteractiveOptions(args: readonly string[]): IInteractiveOptions {
	const scopeIndex: number = args.indexOf("--write-scope");
	const writeScope: string | undefined = scopeIndex === -1 ? "workspace" : args[scopeIndex + 1];
	if (writeScope !== "workspace" && writeScope !== "host") {
		throw invalidInteractiveArguments();
	}

	const positionals: readonly string[] = scopeIndex === -1
		? args : [...args.slice(0, scopeIndex), ...args.slice(scopeIndex + 2)];
	if (positionals.length === 0) {
		return { writeScope };
	}

	const [command, id]: readonly string[] = positionals;
	if (command !== "resume" || positionals.length > 2 ||
		(id !== undefined && (id === "" || id.startsWith("-") || /\s/u.test(id)))) {
		throw invalidInteractiveArguments();
	}

	return { writeScope, resume: id === undefined ? "list" : { id } };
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
