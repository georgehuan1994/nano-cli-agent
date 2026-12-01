import "dotenv/config";

import { createOpenAI } from "@ai-sdk/openai";
import type { LanguageModel } from "ai";

import { readOpenAIConfig } from "../agent/config.js";
import type { IOpenAIConfig } from "../types.js";
import { runSuite, type TEvalSuite } from "./run.js";

async function main(): Promise<void> {
	const suite: string | undefined = process.argv[2];
	if (suite !== undefined && suite !== "file-tools" && suite !== "shell-tools") {
		throw new Error("用法：pnpm eval [file-tools|shell-tools]");
	}

	const { baseURL, apiKey, modelName }: IOpenAIConfig = readOpenAIConfig(process.env);
	const model: LanguageModel = createOpenAI({ baseURL, apiKey }).chat(modelName);

	const suites: readonly TEvalSuite[] = suite === undefined ? ["file-tools", "shell-tools"] : [suite];
	for (const name of suites) {
		await runSuite(name, model);
	}
}

try {
	await main();
} catch (error) {
	const message: string = error instanceof Error ? error.message : "评估失败。";
	process.stderr.write(`${message}\n`);
	process.exitCode = 1;
}
