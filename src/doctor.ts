import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { promisify, stripVTControlCharacters } from "node:util";

import { modelApiType } from "./agent/config.js";
import { linuxExecutionUnavailable, verifyLinuxExecutionWorkspace } from "./agent/execution/linux/process.js";
import { windowsWorkspaceUnavailable } from "./agent/execution/windows/backend.js";
import { windowsHostUnavailable } from "./agent/execution/windows/host.js";
import { findShell } from "./agent/execution/windows/invocation.js";
import { findWorkspaceGit, gitWorkspaceEnvironment } from "./agent/sessions/workspace.js";
import { validateInteractiveNode } from "./interactiveRuntime.js";
import type { IOpenAIConfig } from "./types.js";
import { findVSCode } from "./ui/vscodeDiscovery.js";

interface IDoctorOptions {
	/** 已解析的执行根 */
	readonly workspaceRoot: string;
	/** SessionStore 正在使用的绝对目录 */
	readonly stateDirectory: string;
	/** 网关检查时使用的当前模型设置 */
	readonly config?: IOpenAIConfig | undefined;
	/** 适合展示的配置解析错误 */
	readonly configError?: string | undefined;
	/** 是否明确要求发出一次网关请求 */
	readonly checkGateway?: boolean | undefined;
	/** 可取消后台检查的信号 */
	readonly signal?: AbortSignal | undefined;
}

interface IDoctorCheck {
	/** 终端显示的检查项目 */
	readonly name: string;
	/** 必需配置失败、可选资源缺失与跳过分别展示 */
	readonly status: "ok" | "warning" | "error" | "skipped";
	/** 可用状态、版本或对当前故障的具体说明 */
	readonly detail: string;
}

interface IDoctorResult {
	/** 所有必需检查和已显式请求的网关检查均通过 */
	readonly ok: boolean;
	/** 顺序适合终端展示的诊断记录 */
	readonly checks: readonly IDoctorCheck[];
}

const execLocal: typeof execFile.__promisify__ = promisify(execFile);

/** 检查当前交互运行时版本 */
function checkNode(): IDoctorCheck {
	try {
		validateInteractiveNode(process.versions.node);
		return { name: "Node.js", status: "ok", detail: process.versions.node };
	} catch (error) {
		return { name: "Node.js", status: "error", detail: error instanceof Error ? error.message : "版本不可用" };
	}
}

/**
 * 查询 Git 程序的版本，以便区分普通目录与未安装 Git
 * @param root 当前执行根
 * @param signal 用户的取消信号
 */
async function checkGit(root: string, signal: AbortSignal | undefined): Promise<IDoctorCheck> {
	const git: string | undefined = await findWorkspaceGit(root);
	signal?.throwIfAborted();
	if (git === undefined) {
		return { name: "Git", status: "warning", detail: "PATH 上找不到工作区以外的 Git" };
	}

	try {
		const { stdout }: { stdout: string } = await execLocal(git, ["--version"], {
			cwd: root, env: gitWorkspaceEnvironment(), signal, timeout: 3_000, maxBuffer: 4_096, windowsHide: true,
		});
		return { name: "Git", status: "ok", detail: stdout.trim() };
	} catch {
		signal?.throwIfAborted();
		return { name: "Git", status: "warning", detail: "PATH 上找不到可用的 Git" };
	}
}

/**
 * 从现有状态目录或最近的父目录判断能否继续保存
 * @param directory 要检查的状态目录或其祖先
 * @param requested 状态目录的完整绝对路径
 */
async function checkState(directory: string, requested: string = directory): Promise<IDoctorCheck> {
	try {
		if (!(await stat(directory)).isDirectory()) {
			return { name: "会话目录", status: "error", detail: `${directory} 不是目录` };
		}

		await access(directory, constants.R_OK | constants.W_OK | constants.X_OK);
		return { name: "会话目录", status: "ok", detail: directory === requested ? directory
			: `${requested} 尚未创建，首次保存时可初始化` };
	} catch (error) {
		const parent: string = dirname(directory);
		if (error instanceof Error && "code" in error && error.code === "ENOENT" && parent !== directory) {
			return checkState(parent, requested);
		}

		return { name: "会话目录", status: "error", detail: `无法读写 ${directory}` };
	}
}

/**
 * 核对当前工作区是否可读
 * @param root 会话实际使用的执行根
 */
async function checkFiles(root: string): Promise<IDoctorCheck> {
	try {
		await access(root, constants.R_OK | constants.X_OK);
		return { name: "文件读取", status: "ok", detail: root };
	} catch {
		return { name: "文件读取", status: "error", detail: `无法访问 ${root}` };
	}
}

/**
 * 根据平台报告工作区命令与宿主 PTY 各自的可用条件
 * @param root 当前工作区
 */
async function checkExecution(root: string): Promise<IDoctorCheck[]> {
	let command: string | undefined;
	let terminal: string | undefined;
	if (process.platform === "linux" && process.arch === "x64") {
		terminal = linuxExecutionUnavailable();
		command = terminal ?? verifyLinuxExecutionWorkspace(root)?.message;
	} else if (process.platform === "win32" && process.arch === "x64") {
		const shell: string | undefined = findShell(root, process.env) === undefined ? "找不到可用的 PowerShell" : undefined;
		command = shell ?? await windowsWorkspaceUnavailable(root);
		terminal = shell ?? windowsHostUnavailable();
		if (terminal === undefined) {
			try {
				await import("node-pty");
			} catch {
				terminal = "无法载入 node-pty";
			}
		}
	} else {
		command = terminal = "当前平台未提供本地执行后端";
	}

	return [
		{ name: "工作区命令", status: command === undefined ? "ok" : "warning", detail: command ?? "可用" },
		{ name: "宿主 PTY", status: terminal === undefined ? "ok" : "warning", detail: terminal ?? "可用，启动时使用现有授权" },
	];
}

/**
 * 用固定且不含工作区数据的输入检查所选模型协议和凭据
 * @param config 已通过配置解析的模型与凭据
 * @param signal 用户主动取消本次探测的信号
 */
async function checkConfiguredGateway(config: IOpenAIConfig, signal: AbortSignal | undefined): Promise<IDoctorCheck> {
	const name: string = "网关连通性";
	const timeout: AbortSignal = AbortSignal.timeout(5_000);
	try {
		const responses: boolean = modelApiType(config) === "responses";
		const path: string = responses ? "/responses" : "/chat/completions";
		const body: object = responses ? { model: config.modelName, input: "Reply OK.", store: false }
			: { model: config.modelName, messages: [{ role: "user", content: "Reply OK." }] };
		const response: Response = await fetch(`${config.baseURL}${path}`, {
			method: "POST", redirect: "error",
			headers: { "Authorization": `Bearer ${config.apiKey}`, "Content-Type": "application/json" },
			body: JSON.stringify(body),
			signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
		});
		// 网关错误原文可能包含凭据或请求内容，只展示 HTTP 状态码
		await response.body?.cancel();
		return { name, status: response.ok ? "ok" : "error", detail: `HTTP ${String(response.status)}` };
	} catch {
		signal?.throwIfAborted();
		return { name, status: "error", detail: timeout.aborted ? "请求超时" : "请求失败，请检查端点和网络" };
	}
}

/**
 * 根据显式网络开关和配置状态构造网关诊断
 * @param options CLI 或交互面板传入的诊断上下文
 */
async function checkGateway(options: IDoctorOptions): Promise<IDoctorCheck> {
	if (options.checkGateway !== true) {
		return { name: "网关连通性", status: "skipped", detail: "可用 --check-gateway 显式检查" };
	}

	if (options.config === undefined) {
		return { name: "网关连通性", status: "error", detail: "请先修正模型配置" };
	}

	return checkConfiguredGateway(options.config, options.signal);
}

/**
 * 检查 VS Code 启动入口，无需启动外部编辑器
 * @param env 用户环境的 PATH
 */
async function checkEditor(env: NodeJS.ProcessEnv): Promise<IDoctorCheck> {
	const code: string | undefined = await findVSCode(env);
	return { name: "VS Code", status: code === undefined ? "warning" : "ok",
		detail: code ?? "PATH 上找不到 VS Code 启动入口" };
}

/**
 * 合并离线及显式网络检查，供独立 CLI 和终端面板共用
 * @param options 已解析的工作区、配置及检查选项
 */
export async function runDoctor(options: IDoctorOptions): Promise<IDoctorResult> {
	options.signal?.throwIfAborted();
	const [git, state, files, execution, editor, gateway]: [
		IDoctorCheck, IDoctorCheck, IDoctorCheck, IDoctorCheck[], IDoctorCheck, IDoctorCheck,
	] = await Promise.all([
		checkGit(options.workspaceRoot, options.signal), checkState(options.stateDirectory, options.stateDirectory),
		checkFiles(options.workspaceRoot), checkExecution(options.workspaceRoot), checkEditor(process.env),
		checkGateway(options),
	]);
	options.signal?.throwIfAborted();
	const configuration: IDoctorCheck = options.config === undefined
		? { name: "模型配置", status: "error", detail: options.configError ?? "没有可用的模型配置" }
		: { name: "模型配置", status: "ok", detail: options.config.modelName };
	const checks: IDoctorCheck[] = [checkNode(), git, files, ...execution, state, configuration, editor, gateway];
	/**
	 * 区分需要修复的项目与可选能力提示
	 * @param check 单项诊断结果
	 */
	function failed(check: IDoctorCheck): boolean {
		return check.status === "error";
	}

	return { ok: !checks.some(failed), checks };
}

/**
 * 为标准输出或终端面板格式化诊断结果
 * @param result 一次检查的结构化结果
 */
export function formatDoctorResult(result: IDoctorResult): string {
	const labels: Record<IDoctorCheck["status"], string> = {
		ok: "可用", warning: "提示", error: "故障", skipped: "已跳过",
	};
	const lines: string[] = [];
	for (const { name, status, detail } of result.checks) {
		const safe: string = stripVTControlCharacters(detail).replace(/[\p{Cc}\p{Cf}]/gu, " ").slice(0, 400);
		lines.push(`[${labels[status]}] ${name} · ${safe}`);
	}

	return lines.join("\n");
}
