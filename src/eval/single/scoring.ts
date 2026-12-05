import type { TEvalTarget } from "./cases.js";
import type { TEvalToolName } from "./tools.js";

/**
 * 按用例类别给工具选择打分
 * @param target 用例类别及期望或禁用的工具
 * @param selected 模型选择的工具集合
 * @returns 当前用例 0 到 1 之间的分数
 */
export function scoreSelection(target: TEvalTarget, selected: ReadonlySet<string>): number {
	/**
	 * 判断模型是否选择了给定工具
	 * @param name 期望或禁用的工具名称
	 */
	function isSelected(name: TEvalToolName): boolean {
		return selected.has(name);
	}

	if (target.category === "negative") {
		return target.forbiddenTools.some(isSelected) ? 0 : 1;
	}

	const expected: Set<TEvalToolName> = new Set(target.expectedTools);
	const matches: number = [...expected].filter(isSelected).length;
	if (target.category === "golden") {
		// 必选工具全部命中即可，多选工具不扣分
		return Number(matches === expected.size);
	}

	// secondary 使用集合 F1，同时计入漏选和多选
	return (2 * matches) / (selected.size + expected.size);
}
