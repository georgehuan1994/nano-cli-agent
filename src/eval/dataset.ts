import { readFileSync } from "node:fs";

export type TSingleSuite = "shell-tools";
export type TEvalSuite = TSingleSuite | "agent-multiturn";

export const EVAL_SUITES: readonly TEvalSuite[] = ["shell-tools", "agent-multiturn"];

export const SCORING_VERSIONS: Readonly<Record<TEvalSuite, string>> = {
	"shell-tools": "selection-v3",
	"agent-multiturn": "multiturn-v5",
};

/**
 * 读取套件的原始 JSON，交给对应的用例 schema 校验
 * @param name 数据集对应的套件名称
 */
export function readDataset(name: TEvalSuite): unknown {
	const file: URL = new URL(`../../evals/data/${name}.json`, import.meta.url);
	return JSON.parse(readFileSync(file, "utf8"));
}
