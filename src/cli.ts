#!/usr/bin/env node
import "dotenv/config";

import type { LanguageModel } from "ai";
import type * as ink from "ink";
import type * as react from "react";

import { createOpenAIModel, readOpenAIConfig } from "./agent/config.js";
import type * as laminarRunner from "./eval/runLaminarSuite.js";
import { runLocalSuite, type TEvalSuite } from "./eval/suite.js";
import { initializeLaminar, readLaminarConfig, shutdownLaminar, type TLaminarConfig } from "./laminar.js";
import type { IOpenAIConfig } from "./types.js";
import type * as ui from "./ui/App.js";

/**
 * 运行评估套件
 * @param args 命令行参数
 */
async function runEvaluation(args: readonly string[]): Promise<void> {
	const useLaminar: boolean = args[0] === "--lmnr";
	const suite: string | undefined = args[useLaminar ? 1 : 0];
	if (
		(suite !== undefined && suite !== "file-tools" && suite !== "shell-tools") ||
		args.length > (useLaminar ? 2 : 1)
	) {
		throw new Error(
			useLaminar ? "用法：pnpm eval:lmnr [file-tools|shell-tools]" : "用法：pnpm eval [file-tools|shell-tools]",
		);
	}

	const laminarConfig: TLaminarConfig | undefined = useLaminar ? readLaminarConfig(process.env) : undefined;
	if (useLaminar && laminarConfig === undefined) {
		throw new Error("Laminar 评估需要配置 LMNR_PROJECT_API_KEY。");
	}

	const config: IOpenAIConfig = readOpenAIConfig(process.env);
	const model: LanguageModel = createOpenAIModel(config);
	const suites: readonly TEvalSuite[] = suite === undefined ? ["file-tools", "shell-tools"] : [suite];
	if (useLaminar && laminarConfig !== undefined) {
		const laminar: typeof laminarRunner = await import("./eval/runLaminarSuite.js");
		for (const name of suites) {
			await laminar.runLaminarSuite(name, model, { modelName: config.modelName, laminarConfig });
		}

		return;
	}

	for (const name of suites) {
		await runLocalSuite(name, model, (chunk): void => {
			process.stdout.write(chunk);
		});
	}
}

/** 运行交互式界面 */
async function runInteractive(): Promise<void> {
	if (!process.stdin.isTTY) {
		throw new Error("请在交互式终端中运行 nano-cli-agent。");
	}

	const laminarConfig: TLaminarConfig | undefined = readLaminarConfig(process.env);
	try {
		await initializeLaminar(laminarConfig);

		// 读取 OpenAI 配置
		const config: IOpenAIConfig = readOpenAIConfig(process.env);

		const [{ render }, { createElement }, { App }]: [typeof ink, typeof react, typeof ui] = await Promise.all([
			import("ink"),
			import("react"),
			import("./ui/App.js"),
		]);
		const app: ReturnType<typeof render> = render(createElement(App, { config }));
		await app.waitUntilExit();
	} finally {
		if (laminarConfig !== undefined) {
			await shutdownLaminar().catch((): void => {
				process.stderr.write("未能在退出前发送 Laminar 追踪数据。\n");
			});
		}
	}
}

async function main(): Promise<void> {
	const args: string[] = process.argv.slice(2);
	if (args.includes("--help") || args.includes("-h")) {
		process.stdout.write(
			[
				"Nano CLI Agent",
				"",
				"在交互式终端运行 pnpm start。",
				"输入 exit、quit 或按 Ctrl+C 退出。",
				"",
				"本地评估：pnpm eval [file-tools|shell-tools]",
				"Laminar 评估：pnpm eval:lmnr [file-tools|shell-tools]",
				"省略套件名时运行全部套件。",
				"",
				"网关配置见 .env.example。",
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

		await runInteractive();
	} catch (error) {
		const fallback: string = isEvaluation ? "评估失败。" : "启动失败。";
		const message: string = error instanceof Error ? error.message : fallback;
		process.stderr.write(`${message}\n`);
		process.exitCode = 1;
	}
}

await main();
