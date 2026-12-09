import { realpathSync, statSync } from "node:fs";

import type { TWriteScope } from "./agent/execution/types.js";

export const WRITE_SCOPE_USAGE: string = "[--write-scope workspace|host]";

/**
 * 从交互入口参数取得本会话的初始写入范围
 * @param args 交互命令行参数
 * @throws 参数不完整、重复或包含未知选项时拒绝启动
 */
export function parseWriteScope(args: readonly string[]): TWriteScope {
	if (args.length === 0) {
		return "workspace";
	}

	const [flag, scope]: readonly string[] = args;
	if (args.length === 2 && flag === "--write-scope" && (scope === "workspace" || scope === "host")) {
		return scope;
	}

	throw new Error(`交互模式用法为 pnpm start ${WRITE_SCOPE_USAGE}`);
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
