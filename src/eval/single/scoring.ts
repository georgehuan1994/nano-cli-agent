import type { TEvalTarget } from "./cases.js";

/**
 * 判断模型是否按用例要求选择 runCommand 或直接回答
 * @param target 用例要求的工具选择
 * @param selected 模型选择的工具集合
 * @returns 选择正确时返回 1，其他情况返回 0
 */
export function scoreSelection(target: TEvalTarget, selected: ReadonlySet<string>): number {
	if (target.category === "negative") {
		return Number(selected.size === 0);
	}

	return Number(selected.size === 1 && selected.has(target.expectedTools[0]));
}
