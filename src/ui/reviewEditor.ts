import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { delimiter, isAbsolute, join } from "node:path";

import { type ClipboardService, type CliRenderer, createClipboard, createHostClipboard,
	createRendererClipboardAdapter } from "@opentui/core";

import { type ISessionWorkspace, readSessionWorkspace } from "../agent/sessions/workspace.js";

/**
 * 判断环境变量名是否指向可执行文件搜索路径
 * @param key 环境继承时保留原始大小写的变量名
 */
function isPathKey(key: string): boolean {
	return key.toUpperCase() === "PATH";
}

/**
 * 获取 PATH 上 VS Code 的直接启动入口
 * @param env 当前进程的系统环境
 */
async function findVSCode(env: NodeJS.ProcessEnv): Promise<string | undefined> {
	const pathKey: string | undefined = Object.keys(env).find(isPathKey);
	const path: string = pathKey === undefined ? "" : env[pathKey] ?? "";
	for (const entry of path.split(delimiter)) {
		const directory: string = entry.replace(/^"|"$/gu, "");
		if (!isAbsolute(directory)) {
			continue;
		}

		const candidates: string[] = [join(directory, process.platform === "win32" ? "Code.exe" : "code")];
		if (process.platform === "win32") {
			try {
				if ((await stat(join(directory, "code.cmd"))).isFile()) {
					candidates.push(join(directory, "..", "Code.exe"));
				}
			} catch {
				// 只有标准的 code.cmd 安装入口可以用于查找上级目录的 Code.exe
			}
		}

		for (const candidate of candidates) {
			try {
				if ((await stat(candidate)).isFile()) {
					await access(candidate, constants.X_OK);
					return candidate;
				}
			} catch {
				// 此处没有直接可启动的 VS Code，继续检查 PATH 上的安装
			}
		}
	}

	return undefined;
}

/**
 * 打开项目或现有文件，避免 VS Code 将已经删除的路径作为新文件打开
 * @param root 选中项目的根目录
 * @param path 文件行所指向的绝对路径，省略时打开项目
 */
export async function openReviewInVSCode(root: string, path?: string): Promise<string> {
	const code: string | undefined = await findVSCode(process.env);
	if (code === undefined) {
		throw new Error("找不到 VS Code 启动入口。可复制路径后手动打开。");
	}

	const workspace: ISessionWorkspace = await readSessionWorkspace(root);
	const project: string = workspace.gitRoot ?? workspace.executionRoot;
	let existingFile: string | undefined;
	if (path !== undefined) {
		try {
			if ((await stat(path)).isFile()) {
				existingFile = path;
			}
		} catch {
			// 文件已删除或无法读取时仍然可以打开项目
		}
	}

	const args: string[] = existingFile === undefined ? [project] : ["--goto", `${existingFile}:1`];
	const env: NodeJS.ProcessEnv = { ...process.env };
	for (const key of Object.keys(env)) {
		if (/^(?:OPENAI_API_KEY|DEEPSEEK_SEARCH_API_KEY|LMNR_PROJECT_API_KEY|ELECTRON_RUN_AS_NODE)$/iu.test(key)) {
			env[key] = undefined;
		}
	}

	// 直接传 argv，避免 Windows 的 code.cmd 重新解释项目或文件名
	const child: ChildProcess = spawn(code, args, { cwd: project, detached: true, stdio: "ignore", env });
	await once(child, "spawn");
	child.unref();
	return path !== undefined && existingFile === undefined
		? "已请求打开项目。请在 VS Code 的源代码管理视图查看该路径。" : "已发出 VS Code 打开请求。";
}

/**
 * 复制文件路径，并根据宿主与终端的实际回执反馈状态
 * @param renderer 当前终端的剪贴板边界
 * @param path 要复制的原始文件路径
 */
export async function copyReviewPath(renderer: CliRenderer, path: string): Promise<string> {
	const clipboard: ClipboardService = createClipboard({
		host: createHostClipboard(), terminal: createRendererClipboardAdapter(renderer),
	});
	try {
		const result: Awaited<ReturnType<ClipboardService["writeText"]>> =
			await clipboard.writeText(path, { destination: "best-available" });
		if (result.host.status === "written") {
			return "已复制路径。";
		}

		return result.terminal.status === "attempted" ? "已向终端发出路径复制请求。" : "剪贴板不可用，可展开详情查看路径。";
	} finally {
		await clipboard.dispose();
	}
}
