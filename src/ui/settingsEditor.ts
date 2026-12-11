import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { stat } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";

import { localChildEnvironment } from "../agent/localEnvironment.js";
import { findProjectRoot } from "../agent/system/projectInstructions.js";
import { findVSCode } from "./vscodeDiscovery.js";

/**
 * 从系统安装位置选择文件编辑入口，不从工作区查找可执行文件
 * @param env 操作系统路径和图形会话环境
 */
function systemEditor(env: NodeJS.ProcessEnv): string | undefined {
	if (process.platform === "win32") {
		const directory: string = env["SystemRoot"] ?? "C:\\Windows";
		return isAbsolute(directory) ? join(directory, "System32", "notepad.exe") : undefined;
	}

	if (process.platform === "darwin") {
		return "/usr/bin/open";
	}

	return env["DISPLAY"] !== undefined || env["WAYLAND_DISPLAY"] !== undefined ? "/usr/bin/xdg-open" : undefined;
}

/**
 * 仅以绝对文件名作为参数启动桌面编辑器，不转交进程中的模型凭据
 * @param executable 要启动的系统编辑器的绝对路径
 * @param args 直接交给该应用的参数
 * @param directory 用户配置所在目录
 * @param env 已移除凭据的环境
 */
async function launchEditor(
	executable: string, args: readonly string[], directory: string, env: NodeJS.ProcessEnv,
): Promise<void> {
	const child: ChildProcess = spawn(executable, args, { cwd: directory, env, detached: true, stdio: "ignore" });
	await once(child, "spawn");
	child.unref();
}

/**
 * 打开用户配置文件，允许在编辑器中修复当前无法解析的 JSON
 * @param path 要打开的用户配置的绝对路径
 * @param workspace 固定的会话工作目录，防止选中工作树中不可信的编辑器
 */
export async function openUserSettingsInEditor(path: string, workspace: string): Promise<string> {
	try {
		if (!(await stat(path)).isFile()) {
			throw new Error("用户设置路径不是普通文件。");
		}
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") {
			throw new Error("用户设置文件尚未创建，请先生成示例配置或保存提供商。", { cause: error });
		}

		throw new Error("无法打开用户设置文件。", { cause: error });
	}

	const env: NodeJS.ProcessEnv = localChildEnvironment();
	const code: string | undefined = await findVSCode(env, await findProjectRoot(workspace));
	const directory: string = dirname(path);
	if (code !== undefined) {
		try {
			await launchEditor(code, [path], directory, env);
			return "已请求 VS Code 打开用户设置。保存后可重新载入。";
		} catch {
			// VS Code 无法启动时让系统编辑器尝试打开同一文件
		}
	}

	const fallback: string | undefined = systemEditor(env);
	if (fallback === undefined) {
		throw new Error("未找到可启动的编辑器，可按面板中的用户配置路径手动打开。");
	}

	const args: readonly string[] = process.platform === "darwin" ? ["-t", path] : [path];
	try {
		await launchEditor(fallback, args, directory, env);
	} catch {
		throw new Error("系统编辑器启动失败，可按面板中的用户配置路径手动打开。");
	}

	return "已请求系统编辑器打开用户设置。保存后可重新载入。";
}
