import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { stat } from "node:fs/promises";

import { type ClipboardService, type CliRenderer, createClipboard, createHostClipboard,
	createRendererClipboardAdapter } from "@opentui/core";

import { localChildEnvironment } from "../agent/localEnvironment.js";
import { type ISessionWorkspace, readSessionWorkspace } from "../agent/sessions/workspace.js";
import { findVSCode } from "./vscodeDiscovery.js";

/** 只展示当前文件上最后一次显式操作的回执 */
export class FileActionFeedback {
	private latest: Promise<string> | undefined;

	/** 切换目标时废弃尚未返回的编辑器或剪贴板提示 */
	public clear(): void {
		this.latest = undefined;
	}

	/**
	 * 在发起操作的面板显示宿主反馈
	 * @param request 本次打开或复制请求
	 * @param report 仍在阅读当前文件时使用的提示入口
	 */
	public async show(request: Promise<string>, report: (message: string) => void): Promise<void> {
		this.latest = request;
		let message: string;
		try {
			message = await request;
		} catch (error) {
			message = error instanceof Error ? error.message : "文件操作失败";
		}

		if (this.latest === request) {
			this.clear();
			report(message);
		}
	}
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
	const env: NodeJS.ProcessEnv = localChildEnvironment();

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

		return result.terminal.status === "attempted" ? "已向终端发出路径复制请求。" : `剪贴板不可用 · ${path}`;
	} finally {
		await clipboard.dispose();
	}
}
