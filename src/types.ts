import type { OpenAIChatLanguageModelOptions } from "@ai-sdk/openai";

export type TReasoningEffort = NonNullable<OpenAIChatLanguageModelOptions["reasoningEffort"]>;

export type TModelProvider = "openai" | "deepseek" | "openai-compatible";
export type TModelApiType = "responses" | "chat-completions";

export interface IOpenAIConfig {
	/** 模型网关地址 */
	baseURL: string;
	/** 模型网关的 Bearer 密钥 */
	apiKey: string;
	/** 用于选择模型和搜索适配器的协议提供方，省略时按兼容网关处理 */
	provider?: TModelProvider | undefined;
	/** 模型使用的 API 协议，省略时使用提供方的默认协议 */
	apiType?: TModelApiType | undefined;
	/** 兼容 Chat Completions 网关需要回传 DeepSeek 推理时启用 */
	deepseekChat?: boolean | undefined;
	/** 是否允许使用当前提供方的网页搜索能力 */
	webSearch?: boolean | undefined;
	/** 模型名称 */
	modelName: string;
	/** 推理强度，模型不支持该参数时省略 */
	reasoningEffort?: TReasoningEffort | undefined;
	/** 上下文窗口大小，单位为 token */
	contextWindow?: number | undefined;
	/** 普通模型请求的输出上限，单位为 token */
	maxOutputTokens?: number | undefined;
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
