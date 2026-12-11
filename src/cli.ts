#!/usr/bin/env node
import type { LanguageModel } from "ai";

import { createOpenAIModel } from "./agent/config.js";
import type * as linuxBackend from "./agent/execution/linux/backend.js";
import type { IExecutionBackend } from "./agent/execution/types.js";
import type * as windowsBackend from "./agent/execution/windows/backend.js";
import { type IModelSelection, type ModelProfiles, readModelProfiles } from "./agent/profiles.js";
import type * as sessions from "./agent/sessions/store.js";
import type * as doctor from "./doctor.js";
import { EVAL_SUITES, type TEvalSuite } from "./eval/dataset.js";
import { openReportInViewer, shouldOpenReport } from "./eval/openReport.js";
import type * as laminarRunner from "./eval/runLaminarSuite.js";
import { ReportedEvaluationError, runLocalEvaluation } from "./eval/runLocalSuite.js";
import {
	type IInteractiveOptions, INTERACTIVE_USAGE, parseInteractiveOptions, resolveWorkspaceRoot,
} from "./interactiveOptions.js";
import { restartInteractiveRuntime } from "./interactiveRuntime.js";
import { initializeLaminar, readLaminarConfig, shutdownLaminar, type TLaminarConfig } from "./laminar.js";
import type { TSettingsCredential } from "./settings.js";
import { TerminalWindowSettings } from "./terminalWindowSettings.js";
import type * as controller from "./ui/controller.js";
import type * as terminal from "./ui/terminal.js";

const SUITE_USAGE: string = `[${EVAL_SUITES.join("|")}]`;

/**
 * 运行评估套件
 * @param args 命令行参数
 */
async function runEvaluation(args: readonly string[]): Promise<void> {
	const useLaminar: boolean = args[0] === "--lmnr";
	const requested: string | undefined = args[useLaminar ? 1 : 0];
	/**
	 * 省略名称时运行全部套件
	 * @param name 已注册的评估套件名称
	 */
	function isRequested(name: TEvalSuite): boolean {
		return requested === undefined || requested === name;
	}

	const suites: readonly TEvalSuite[] = EVAL_SUITES.filter(isRequested);
	if (suites.length === 0 || args.length > (useLaminar ? 2 : 1)) {
		throw new Error(`用法：pnpm ${useLaminar ? "eval:lmnr" : "eval"} ${SUITE_USAGE}`);
	}

	const profiles: ModelProfiles = await readModelProfiles(process.cwd());
	const selection: IModelSelection = profiles.resolve();
	if (selection.config === undefined) {
		process.stderr.write(`${selection.error ?? "请先配置评估使用的模型。"}\n`);
		process.exitCode = 1;
		return;
	}

	let laminarConfig: TLaminarConfig | undefined;
	if (useLaminar) {
		const credential: TSettingsCredential = profiles.laminarCredential();
		if (credential.state !== "ready") {
			process.stderr.write(`Laminar 评估需要在 ${profiles.userPath} 中配置 laminar.apiKey。 ${credential.message}\n`);
			process.exitCode = 1;
			return;
		}

		laminarConfig = readLaminarConfig(credential.apiKey);
	}

	const model: LanguageModel = createOpenAIModel(selection.config);
	if (useLaminar && laminarConfig !== undefined) {
		const laminar: typeof laminarRunner = await import("./eval/runLaminarSuite.js");
		for (const name of suites) {
			await laminar.runLaminarSuite(name, model, { modelName: selection.config.modelName, laminarConfig });
		}

		return;
	}

	const reportPath: string = await runLocalEvaluation(suites, model, { modelName: selection.config.modelName });
	if (shouldOpenReport()) {
		try {
			await openReportInViewer(reportPath);
		} catch {
			// 评估结果已经保存，查看器启动失败时保留成功退出状态
			process.stderr.write(`报告已保存，无法自动打开。请手动打开 ${reportPath}\n`);
		}
	}
}

/** 退出时单独报告追踪刷新失败，保留会话清理的结果 */
function reportTraceShutdownFailure(): void {
	process.stderr.write("未能在退出前发送 Laminar 追踪数据。\n");
}

/** 为受支持的交互入口加载此平台的本地后端 */
async function loadExecutionBackend(): Promise<IExecutionBackend | undefined> {
	if (process.arch !== "x64") {
		return undefined;
	}

	try {
		if (process.platform === "win32") {
			const { createWindowsExecutionBackend }: typeof windowsBackend =
				await import("./agent/execution/windows/backend.js");
			return createWindowsExecutionBackend({ enablePty: true });
		}

		if (process.platform === "linux") {
			const { createLinuxExecutionBackend }: typeof linuxBackend =
				await import("./agent/execution/linux/backend.js");
			return createLinuxExecutionBackend();
		}

		return undefined;
	} catch (error) {
		const description: string = error instanceof Error ? error.message : "无法加载本地执行依赖。";
		process.stderr.write(`本地执行后端不可用：${description}\n`);
		return undefined;
	}
}

/**
 * 运行交互式界面，生命周期内只使用启动时解析的工作区
 * @param options 新会话权限和可选恢复目标
 * @param args 用于 FFI 重启的原始 CLI 参数
 */
async function runInteractive(options: IInteractiveOptions, args: readonly string[]): Promise<void> {
	if (!process.stdin.isTTY) {
		throw new Error("请在交互式终端中运行 nano-cli-agent。");
	}

	if (await restartInteractiveRuntime(new URL(import.meta.url), args)) {
		return;
	}

	const workspaceRoot: string = resolveWorkspaceRoot(options.directory ?? process.cwd());
	/**
	 * 为启动目录及后来打开的项目解析设置
	 * @param root 当前选择的真实执行根
	 */
	function loadProfiles(root: string): Promise<ModelProfiles> {
		return readModelProfiles(root, options.profile);
	}

	const profiles: ModelProfiles = await loadProfiles(workspaceRoot);
	const backend: IExecutionBackend | undefined = await loadExecutionBackend();
	const credential: TSettingsCredential = profiles.laminarCredential();
	const laminarConfig: TLaminarConfig | undefined =
		credential.state === "ready" ? readLaminarConfig(credential.apiKey) : undefined;

	try {
		await initializeLaminar(laminarConfig);
		const [{ TerminalController }, { runTerminal }, { SessionStore }]: [
			typeof controller, typeof terminal, typeof sessions,
		] = await Promise.all([
			import("./ui/controller.js"),
			import("./ui/terminal.js"),
			import("./agent/sessions/store.js"),
		]);
		const windowSettings: TerminalWindowSettings | undefined =
			process.platform === "win32" && process.arch === "x64" ? new TerminalWindowSettings() : undefined;
		const session: InstanceType<typeof TerminalController> = new TerminalController(
			profiles, workspaceRoot, options.writeScope, backend, new SessionStore(), loadProfiles, windowSettings,
		);
		const lifecycle: AbortController = new AbortController();
		/** 终端断开或系统要求退出时关闭渲染与作业 */
		function closeTerminal(): void {
			lifecycle.abort();
		}

		process.stdin.on("end", closeTerminal);
		process.stdin.on("close", closeTerminal);
		process.on("SIGINT", closeTerminal);
		process.on("SIGTERM", closeTerminal);
		try {
			await session.initialize(options.resume);
			if (!process.stdin.readableEnded && !process.stdin.destroyed) {
				await runTerminal(session, lifecycle.signal);
			}
		} finally {
			closeTerminal();
			process.stdin.off("end", closeTerminal);
			process.stdin.off("close", closeTerminal);
			process.off("SIGINT", closeTerminal);
			process.off("SIGTERM", closeTerminal);
			await session.close();
		}
	} finally {
		if (laminarConfig !== undefined) {
			await shutdownLaminar().catch(reportTraceShutdownFailure);
		}
	}
}

/**
 * 在独立诊断入口运行同一组检查，配置缺失时也报告本地状态
 * @param options 已解析的执行根、模型选择和网关检查选项
 */
async function runStartupDoctor(options: IInteractiveOptions): Promise<void> {
	const workspaceRoot: string = resolveWorkspaceRoot(options.directory ?? process.cwd());
	const [{ SessionStore }, { runDoctor, formatDoctorResult }]: [
		typeof sessions, typeof doctor,
	] = await Promise.all([
		import("./agent/sessions/store.js"), import("./doctor.js"),
	]);
	const profiles: ModelProfiles = await readModelProfiles(workspaceRoot, options.profile);
	const selection: IModelSelection = profiles.resolve();
	const result: Awaited<ReturnType<typeof runDoctor>> = await runDoctor({
		workspaceRoot, stateDirectory: new SessionStore().directory,
		...(selection.config === undefined ? {} : { config: selection.config }),
		...(selection.error === undefined ? {} : { configError: selection.error }),
		checkGateway: options.doctor?.checkGateway ?? false,
	});
	process.stdout.write(`${formatDoctorResult(result)}\n`);
	if (!result.ok) {
		process.exitCode = 1;
	}
}

/** 分发交互、帮助和评估命令 */
async function main(): Promise<void> {
	const args: string[] = process.argv.slice(2);
	if (args.includes("--help") || args.includes("-h")) {
		process.stdout.write(
			[
				"Nano CLI Agent",
				"",
				`在交互式终端运行 nca ${INTERACTIVE_USAGE}（源码入口为 pnpm start）。`,
				"Windows ZIP 安装版使用 nca --inline 在当前终端运行，可接 resume 或其他 CLI 参数。",
				"在空白输入区按 / 打开命令菜单，按 ? 或输入 /help 查看快捷键。",
				"使用 nca resume 或 /resume 浏览当前目录的会话，附加会话 ID 可直接恢复，/new 新开会话。",
				"用 -C <path> 选择执行根，用 --profile <name> 选择模型配置。",
				"用 nca doctor 查看本地诊断，添加 --check-gateway 显式检查网关。",
				"写入范围默认为 workspace，输入 /permissions workspace 可收回宿主权限。",
				"输入 exit、quit 或按 Ctrl+C 退出。",
				"",
				`本地评估：pnpm eval ${SUITE_USAGE}`,
				"本地评估逐套显示进度，Markdown 报告保存在 evals/reports/，桌面环境中成功完成后自动打开。",
				`Laminar 评估：pnpm eval:lmnr ${SUITE_USAGE}`,
				"省略套件名时运行全部套件。",
				"",
				"网关配置示例见 .nca/settings.example.json，在 /settings 中可创建或重新加载用户配置。",
				"",
			].join("\n"),
		);
		return;
	}

	const isEvaluation: boolean = args[0] === "eval";
	try {
		if (isEvaluation) {
			await runEvaluation(args.slice(1));
			return;
		}

		const options: IInteractiveOptions = parseInteractiveOptions(args);
		if (options.doctor === undefined) {
			await runInteractive(options, args);
		} else {
			await runStartupDoctor(options);
		}
	} catch (error) {
		const fallback: string = isEvaluation ? "评估失败。" : "启动失败。";
		const message: string = error instanceof Error ? error.message : fallback;
		if (!(error instanceof ReportedEvaluationError)) {
			process.stderr.write(`${message}\n`);
		}

		process.exitCode = 1;
	}
}

await main();
