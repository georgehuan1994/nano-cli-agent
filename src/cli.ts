#!/usr/bin/env node
import "dotenv/config";

import { Laminar } from "@lmnr-ai/lmnr";
import { render } from "ink";
import { createElement } from "react";

import { readOpenAIConfig } from "./agent/config.js";
import type { IOpenAIConfig } from "./types.js";
import { App } from "./ui/index.js";

async function main(): Promise<void> {
	const args: string[] = process.argv.slice(2);
	if (args.includes("--help") || args.includes("-h")) {
		process.stdout.write(
			[
				"Nano CLI Agent",
				"",
				"在交互式终端运行 pnpm start。",
				"输入 exit、quit 或按 Ctrl+C 退出。",
				"网关配置见 .env.example。",
				"",
			].join("\n"),
		);
		return;
	}

	try {
		if (!process.stdin.isTTY) {
			throw new Error("请在交互式终端中运行 nano-cli-agent。");
		}

		// 初始化 Laminar 追踪
		const { LMNR_PROJECT_API_KEY: rawLMNRProjectApiKey }: NodeJS.ProcessEnv = process.env;
		const lmnrProjectApiKey: string | undefined = rawLMNRProjectApiKey?.trim();
		if (lmnrProjectApiKey !== undefined && lmnrProjectApiKey !== "") {
			Laminar.initialize({ projectApiKey: lmnrProjectApiKey, instrumentModules: {} });
		}

		// 读取 OpenAI 配置
		const config: IOpenAIConfig = readOpenAIConfig(process.env);

		const app: ReturnType<typeof render> = render(createElement(App, { config }));
		await app.waitUntilExit();
	} catch (error) {
		const message: string = error instanceof Error ? error.message : "启动失败。";
		process.stderr.write(`${message}\n`);
		process.exitCode = 1;
	} finally {
		if (Laminar.initialized()) {
			await Laminar.shutdown().catch((): void => {
				process.stderr.write("未能在退出前发送 Laminar 追踪数据。\n");
			});
		}
	}
}

await main();
