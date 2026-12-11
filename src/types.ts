import type { OpenAIChatLanguageModelOptions } from "@ai-sdk/openai";

export type TReasoningEffort = NonNullable<OpenAIChatLanguageModelOptions["reasoningEffort"]>;

export interface IOpenAIConfig {
	/** OpenAI API 网关地址 */
	baseURL: string;
	/** 模型网关的 Bearer 密钥 */
	apiKey: string;
	/** DeepSeek 网页搜索的独立密钥，缺少时关闭网页搜索 */
	searchApiKey?: string | undefined;
	/** 模型名称 */
	modelName: string;
	/** 推理强度，模型不支持该参数时省略 */
	reasoningEffort?: TReasoningEffort | undefined;
	/** 上下文窗口大小，单位为 token */
	contextWindow?: number | undefined;
}

export interface ITokenUsageInfo {
	/** 输入的 token 数量 */
	inputTokens: number | undefined;
	/** 输出的 token 数量 */
	outputTokens: number | undefined;
	/** 总的 token 数量 */
	totalTokens: number | undefined;
	/** 最后一个模型步骤使用的 token 数量 */
	contextTokens: number | undefined;
}
