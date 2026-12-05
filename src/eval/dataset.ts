import { readFileSync } from "node:fs";

export type TSingleSuite = "file-tools" | "shell-tools";
export type TEvalSuite = TSingleSuite | "agent-multiturn";

export const EVAL_SUITES: readonly TEvalSuite[] = ["file-tools", "shell-tools", "agent-multiturn"];

/**
 * 读取套件的原始 JSON，交给对应的用例 schema 校验
 * @param name 数据集对应的套件名称
 */
export function readDataset(name: TEvalSuite): unknown {
	const file: URL = new URL(`../../evals/data/${name}.json`, import.meta.url);
	return JSON.parse(readFileSync(file, "utf8"));
}
