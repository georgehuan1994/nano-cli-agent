import { Laminar, LaminarAttributes } from "@lmnr-ai/lmnr";
import {
	type LanguageModel,
	type LanguageModelUsage,
	type ModelMessage,
	streamText,
	type StreamTextResult,
	type TextStreamPart,
	type ToolSet,
} from "ai";

import type { IOpenAIConfig, ITokenUsageInfo } from "../types.js";
import { createOpenAIModel, gatewayFailureMessage } from "./config.js";
import { checkInputFits, ContextWindow, ContextWindowError } from "./context/contextWindow.js";
import { type HistoryTurn, type IHistoryCommit, SessionHistory } from "./context/sessionHistory.js";
import type { ExecutionSession } from "./execution/session.js";
import type { TPlanOutcome } from "./sessions/plan.js";
import { deepSeekReasoningOrigin, filterCompatibleMessages, tagDeepSeekReasoning } from "./system/filterMessages.js";
import type { IProjectInstructions } from "./system/projectInstructions.js";
import { buildInteractiveSystemPrompt } from "./system/prompt.js";
import { createPlanTools, type IPlanTools } from "./tools/plan.js";
import { createTools } from "./tools/registry.js";
import { canSearchWeb, createWebSearchTool, type IWebSearchTool } from "./tools/webSearch.js";
import { type TurnBudget, TurnBudgetError } from "./turnBudget.js";

/** 工具调用及其执行结果或错误 */
export type TToolEvent = Extract<TextStreamPart<ToolSet>, { type: "tool-call" | "tool-result" | "tool-error" }>;

interface IRunOptions {
	/** 每当模型生成新的文本时的回调 */
	onToken: (text: string) => void;
	/** 工具调用或执行状态更新时的回调 */
	onToolEvent?: (event: TToolEvent) => void;
	/** 中止信号，用于取消模型请求 */
	abortSignal?: AbortSignal;
	/** 同一 CLI 会话中跨轮持有的本地作业及权限 */
	executionSession?: ExecutionSession;
	/** 在本轮开始时读取并固定的项目规则 */
	projectInstructions?: IProjectInstructions;
	/** 交互轮次共享的主模型、摘要和活动时间预算 */
	budget?: TurnBudget;
	/** 提供规划模式专用工具的真实执行根 */
	planRoot?: string;
	/** 成功答复发布前持久化消息组和摘要，失败时不提交内存历史 */
	beforeCommit?: (record: IHistoryCommit, result: IRunResult) => void;
}

export interface IRunResult {
	/** 模型生成的文本 */
	text: string;
	/** token 用量 */
	usage: ITokenUsageInfo;
	/** 明确停在用户提问或计划审阅边界时的结构化结果 */
	planOutcome?: TPlanOutcome;
}

export interface IGatewayFailure {
	/** 已脱敏、可以直接写入终端和会话日志的失败信息 */
	readonly gatewayFailure: string;
}

export type TRunOutcome = IRunResult | IGatewayFailure;

const PLAN_INSTRUCTIONS: string = [
	"Plan mode is read-only. Explore the workspace using the available tools and do not execute or edit files.",
	"Search for the relevant entry points and read only what is needed to resolve the design and its risks.",
	"Use askUser as soon as a user decision materially affects the plan. Ask one focused question at a time.",
	"After the user answers, reuse the evidence already collected and finish the plan once the design is clear.",
	"When the plan is ready for approval, call proposePlan with the goal, ordered steps, and acceptance criteria.",
].join(" ");

/**
 * 为实际运行和引用预检装配相同的模式说明
 * @param config 本轮模型配置及搜索状态
 * @param instructions 当前轮固定的项目规则
 * @param planning 是否处于只读规划模式
 */
function systemPromptForRound(
	config: IOpenAIConfig, instructions: IProjectInstructions | undefined, planning: boolean,
): string {
	const base: string = buildInteractiveSystemPrompt(instructions, !planning && canSearchWeb(config));
	return planning ? `${base}\n\n${PLAN_INSTRUCTIONS}` : base;
}

/**
 * 在保存文件引用前检查实际给模型的请求能否进入上下文
 * @param config 本轮模型和可用凭据
 * @param prompt 含已读取引用及恢复上下文的模型输入
 * @param projectInstructions 本轮固定的根级规则
 * @param executionSession 提供本地工具的执行会话
 * @param planRoot 规划状态下发布受控工具的工作区根
 */
export function checkInteractiveInput(
	config: IOpenAIConfig, prompt: string, projectInstructions: IProjectInstructions | undefined,
	executionSession: ExecutionSession,
	planRoot?: string,
): Promise<void> {
	const turn: HistoryTurn = new SessionHistory().begin(prompt);
	const planTools: ToolSet | undefined = planRoot === undefined ? undefined : createPlanTools(planRoot).tools;
	const webSearch: IWebSearchTool | undefined = planTools === undefined ? createWebSearchTool(config) : undefined;
	const tools: ToolSet = createTools(webSearch, turn, undefined, executionSession, planTools);
	const systemPrompt: string = systemPromptForRound(config, projectInstructions, planTools !== undefined);
	return checkInputFits(config, tools, systemPrompt, prompt);
}

/**
 * 累加网关报告的 token 用量，未上报的字段维持原值
 * @param previous 已完成请求的统计
 * @param current 本次请求的统计
 */
function addTokens(previous: number | undefined, current: number | undefined): number | undefined {
	return current === undefined ? previous : (previous ?? 0) + current;
}

type TMessageTurnArguments = [messages: ModelMessage[], options: IRunOptions];
type TSessionTurnArguments = [session: SessionHistory, prompt: string, options: IRunOptions];
type TTurnArguments = TMessageTurnArguments | TSessionTurnArguments;

/**
 * 区分传入已有会话和直接传入消息数组的调用，不判断会话是否已有历史
 * @param args 本轮输入和运行选项
 */
function usesSession(args: TTurnArguments): args is TSessionTurnArguments {
	return args[0] instanceof SessionHistory;
}

/** 流错误由消费 fullStream 的调用方处理 */
function handleStreamError(): void {}

/**
 * 完成一条用户请求，有工具结果就带着它再问模型，直到拿到最终答复
 * 一轮可以包含多个模型步骤，只有整轮成功才把原始消息和摘要写回会话
 * @param config OpenAI 配置
 * @param args 会话与本轮输入或独立消息数组，以及流式回调与取消信号
 * @returns 最终答复及本轮用量，或可直接展示的网关失败
 */
export async function runAgentOutcome(
	config: IOpenAIConfig,
	...args: TTurnArguments
): Promise<TRunOutcome> {
	let turn: HistoryTurn;
	let options: IRunOptions;

	// 有会话时直接在原会话上开启本轮；传入消息数组时则创建临时会话
	if (usesSession(args)) {
		const [session, prompt, runOptions]: TSessionTurnArguments = args;
		turn = session.begin(prompt);
		options = runOptions;
	} else {
		const [messages, runOptions]: TMessageTurnArguments = args;
		turn = new SessionHistory().begin(filterCompatibleMessages(messages));
		options = runOptions;
	}

	const { abortSignal: callerSignal, budget }: IRunOptions = options;
	const turnLifetime: AbortController = new AbortController();
	const signals: AbortSignal[] = [turnLifetime.signal];
	if (callerSignal !== undefined) {
		signals.push(callerSignal);
	}

	if (budget !== undefined) {
		signals.push(budget.signal);
	}

	const abortSignal: AbortSignal = AbortSignal.any(signals);
	const usage: ITokenUsageInfo = {
		inputTokens: undefined, outputTokens: undefined, totalTokens: undefined, contextTokens: undefined,
	};

	/**
	 * 将一次生成或摘要请求计入本轮用量
	 * @param stepUsage 网关返回的一次请求用量
	 */
	function recordUsage(stepUsage: LanguageModelUsage): void {
		usage.inputTokens = addTokens(usage.inputTokens, stepUsage.inputTokens);
		usage.outputTokens = addTokens(usage.outputTokens, stepUsage.outputTokens);
		usage.totalTokens = addTokens(usage.totalTokens, stepUsage.totalTokens);
	}

	try {
		const model: LanguageModel = createOpenAIModel(config);
		const reasoningOrigin: string | undefined = deepSeekReasoningOrigin(config);
		let readLimit: number;

		/** 历史工具执行时才读取本步骤的最大页长，因为每一步的剩余空间都可能不同 */
		function pageLimit(): number {
			return readLimit;
		}

		// 历史工具从 turn 回查原始记录；ContextWindow 只决定这一次请求要发哪些消息
		const plan: IPlanTools | undefined = options.planRoot === undefined ? undefined : createPlanTools(options.planRoot);
		const webSearch: IWebSearchTool | undefined = plan === undefined
			? createWebSearchTool(config, budget, recordUsage) : undefined;
		const tools: ToolSet = createTools(webSearch, turn, pageLimit, options.executionSession, plan?.tools);
		const systemPrompt: string = systemPromptForRound(config, options.projectInstructions, plan !== undefined);
		const context: ContextWindow = new ContextWindow(config, tools, model, turn,
			abortSignal, recordUsage, systemPrompt, budget);

		// 开始循环处理每一步模型请求
		for (;;) {
			abortSignal.throwIfAborted();

			// 每一步发请求前都重算输入预算，因为上一步的工具结果可能很长
			const messages: ModelMessage[] = await context.prepare();

			readLimit = context.pageLimit;
			// AI SDK 的工具 span 会记录原始异常，因此交互模式只显式追踪模型步骤的统计
			const span: ReturnType<typeof Laminar.startSpan> | undefined = Laminar.initialized()
				? Laminar.startSpan({ name: "nano-cli-agent.model", spanType: "LLM" }) : undefined;
			let result: StreamTextResult<ToolSet, never>;
			let responseMessages: Awaited<StreamTextResult<ToolSet, never>["response"]>["messages"];
			let stepUsage: LanguageModelUsage;
			try {
				budget?.consumeRequest();
				result = streamText({
					model, system: systemPrompt, messages, tools, abortSignal, onError: handleStreamError,
				});
				// 流事件用于实时显示，等该步骤结束后才把完整的消息存入历史
				for await (const part of result.fullStream) {
					if (part.type === "text-delta") {
						options.onToken(part.text);
					} else if (part.type === "tool-call" || part.type === "tool-result" || part.type === "tool-error") {
						options.onToolEvent?.(part);
					} else if (part.type === "error") {
						const gatewayFailure: string | undefined = gatewayFailureMessage(part.error);
						if (gatewayFailure !== undefined && !abortSignal.aborted) {
							return { gatewayFailure };
						}

						throw part.error;
					} else if (part.type === "abort") {
						throw new Error("模型请求已取消。");
					}
				}

				({ messages: responseMessages } = await result.response);
				stepUsage = await result.usage;
				span?.setAttributes({
					[LaminarAttributes.REQUEST_MODEL]: config.modelName,
					[LaminarAttributes.INPUT_TOKEN_COUNT]: stepUsage.inputTokens,
					[LaminarAttributes.OUTPUT_TOKEN_COUNT]: stepUsage.outputTokens,
					[LaminarAttributes.TOTAL_TOKEN_COUNT]: stepUsage.totalTokens,
				});
			} finally {
				span?.end();
			}

			recordUsage(stepUsage);

			abortSignal.throwIfAborted();

			// SDK 已执行本地工具，并把调用和结果放在消息里，先存入本轮供下一步使用
			turn.stage(tagDeepSeekReasoning(responseMessages, reasoningOrigin));
			const planOutcome: TPlanOutcome | undefined = plan?.outcome();

			// 最后一条是工具结果时，模型还没看过它，回到 prepare 再组装一次输入
			if (planOutcome === undefined && responseMessages.at(-1)?.role === "tool") {
				continue;
			}

			const text: string = planOutcome?.kind === "question" ? "正在等待用户回答。"
				: planOutcome?.kind === "proposal" ? "计划已提交审阅。" : await result.text;
			if (text.trim() === "") {
				break;
			}

			abortSignal.throwIfAborted();

			budget?.checkActivity();
			// 最终答复有效才一起写回本轮消息和摘要，失败或取消不会提交暂存内容
			const completed: IRunResult = { text, usage: { ...usage, contextTokens: stepUsage.totalTokens },
				...(planOutcome === undefined ? {} : { planOutcome }) };
			/**
			 * 在会话档案提交前交付本轮完整结果
			 * @param record 本轮新增消息及其摘要边界
			 */
			function persist(record: IHistoryCommit): void {
				options.beforeCommit?.(record, completed);
			}

			turn.commit(context.checkpoint, options.beforeCommit === undefined ? undefined : persist);
			return completed;
		}
	} catch (error) {
		if (callerSignal?.aborted === true) {
			throw new Error("模型请求已取消。", { cause: error });
		}

		const budgetError: unknown = budget?.signal.reason;
		if (budgetError instanceof TurnBudgetError) {
			throw budgetError;
		}

		if (error instanceof ContextWindowError) {
			throw error;
		}

		const gatewayFailure: string | undefined = gatewayFailureMessage(error);
		if (gatewayFailure !== undefined) {
			return { gatewayFailure };
		}

		throw new Error("模型请求失败，请检查网关地址、连接和模型配置。", { cause: error });
	} finally {
		// 工具和流式回调可能早于 SDK 结束时失败，取消仍归本轮持有的操作
		turnLifetime.abort();
	}

	return { gatewayFailure: "网关返回了空回复。" };
}

/**
 * 保留给需要直接获取成功结果或异常的调用者使用的接口
 * @param config 已校验的网关和模型配置
 * @param args 会话、输入及流式回调
 */
export async function runAgent(config: IOpenAIConfig, ...args: TTurnArguments): Promise<IRunResult> {
	const outcome: TRunOutcome = await runAgentOutcome(config, ...args);
	if ("gatewayFailure" in outcome) {
		throw new Error(outcome.gatewayFailure);
	}

	return outcome;
}
