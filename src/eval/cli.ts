import "dotenv/config";

import { createOpenAI } from "@ai-sdk/openai";
import type { LanguageModel } from "ai";

import { readOpenAIConfig } from "../agent/config.js";
import type { IOpenAIConfig } from "../types.js";
import type * as laminarRunner from "./runLaminarSuite.js";
import { runLocalSuite, type TEvalSuite } from "./suite.js";

async function main(): Promise<void> {
	const useLaminar: boolean = process.argv[2] === "--lmnr";
	const suite: string | undefined = process.argv[useLaminar ? 3 : 2];
	if (
		(suite !== undefined && suite !== "file-tools" && suite !== "shell-tools") ||
		(useLaminar && (suite === undefined || process.argv.length > 4))
	) {
		throw new Error(
			useLaminar ? "用法：pnpm eval:lmnr <file-tools|shell-tools>" : "用法：pnpm eval [file-tools|shell-tools]",
		);
	}

	const { LMNR_PROJECT_API_KEY: rawProjectApiKey }: NodeJS.ProcessEnv = process.env;
	const projectApiKey: string | undefined = useLaminar ? (rawProjectApiKey?.trim() ?? "") : undefined;
	if (projectApiKey === "") {
		throw new Error("Laminar 评估需要配置 LMNR_PROJECT_API_KEY。");
	}

	const { baseURL, apiKey, modelName }: IOpenAIConfig = readOpenAIConfig(process.env);
	const model: LanguageModel = createOpenAI({ baseURL, apiKey }).chat(modelName);
	if (suite !== undefined && projectApiKey !== undefined) {
		const laminar: typeof laminarRunner = await import("./runLaminarSuite.js");
		await laminar.runLaminarSuite(suite, model, { modelName, projectApiKey });
		return;
	}

	const suites: readonly TEvalSuite[] = suite === undefined ? ["file-tools", "shell-tools"] : [suite];
	for (const name of suites) {
		await runLocalSuite(name, model, (chunk): void => {
			process.stdout.write(chunk);
		});
	}
}

try {
	await main();
} catch (error) {
	const message: string = error instanceof Error ? error.message : "评估失败。";
	process.stderr.write(`${message}\n`);
	process.exitCode = 1;
}
