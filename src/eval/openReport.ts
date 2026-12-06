import type { ChildProcess } from "node:child_process";

import type * as systemViewer from "open";

import { isCI } from "./localOutput.js";

/**
 * 判断本次本地运行是否应启动桌面查看器
 * @param platform 运行 CLI 的操作系统
 * @param env 用于识别 CI 和 Linux 图形会话的环境变量
 */
export function shouldOpenReport(
	platform: NodeJS.Platform = process.platform,
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	return !isCI(env) && (platform !== "linux" || Boolean(env["DISPLAY"]) || Boolean(env["WAYLAND_DISPLAY"]));
}

/**
 * 通过系统文件关联打开已经写完的 Markdown 报告
 * @param reportPath 本次评估生成的报告绝对路径
 */
export async function openReportInViewer(reportPath: string): Promise<void> {
	const { default: open }: typeof systemViewer = await import("open");
	const launcher: ChildProcess = await open(reportPath);
	// Windows 启动器会在交给默认应用后退出，此时可以检查退出码
	if (typeof launcher.exitCode === "number" && launcher.exitCode !== 0) {
		throw new Error(`报告查看器启动失败（退出码 ${String(launcher.exitCode)}）`);
	}
}
