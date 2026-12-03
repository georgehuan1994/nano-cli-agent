import { Text } from "ink";
import type { ReactElement } from "react";

import type { ITokenUsageInfo } from "../../types.js";

const number: Intl.NumberFormat = new Intl.NumberFormat("zh-CN");
const compactNumber: Intl.NumberFormat = new Intl.NumberFormat("en-US", {
	notation: "compact",
	maximumFractionDigits: 2,
});

interface ITokenUsageProps {
	/** 本轮 token 统计和上下文用量 */
	usage: ITokenUsageInfo | undefined;
	/** 模型支持的上下文容量，单位为 token */
	contextWindow: number | undefined;
}

/**
 * 显示本轮 token 统计和上下文窗口用量
 * @param props 用量统计和模型容量
 */
export function TokenUsage({ usage, contextWindow }: ITokenUsageProps): ReactElement | undefined {
	if (!usage) {
		return undefined;
	}

	const { inputTokens, outputTokens, totalTokens, contextTokens }: ITokenUsageInfo = usage;
	const contextUsed: string = contextTokens === undefined ? "" : `${compactNumber.format(contextTokens)}/`;
	const counts: string[] = [
		inputTokens === undefined ? "" : `输入 ${number.format(inputTokens)}`,
		outputTokens === undefined ? "" : `输出 ${number.format(outputTokens)}`,
		totalTokens === undefined ? "" : `合计 ${number.format(totalTokens)}`,
		contextWindow === undefined ? "" : `上下文窗口 ${contextUsed}${compactNumber.format(contextWindow)}`,
	].filter(Boolean);
	if (counts.length === 0) {
		return undefined;
	}

	return <Text dimColor>Token · {counts.join(" · ")}</Text>;
}
