import { randomUUID } from "node:crypto";
import { inspect } from "node:util";

import { Laminar, observe } from "@lmnr-ai/lmnr";
import type { ModelMessage } from "ai";
import { Box, useApp } from "ink";
import { type ReactElement, type RefObject, useEffect, useRef, useState } from "react";

import { type IRunResult, runAgent, type TToolEvent } from "../agent/runAgent.js";
import type { IOpenAIConfig, ITokenUsageInfo } from "../types.js";
import { Input } from "./components/Input.js";
import {
	type IToolMessage,
	MessageList,
	MessageView,
	type TMessage,
	type TMessageDraft,
} from "./components/MessageList.js";
import { Spinner } from "./components/Spinner.js";
import { TokenUsage } from "./components/TokenUsage.js";
import { appendInputHistory } from "./inputHistory.js";
import type { TState } from "./types.js";

/**
 * 将工具参数、结果或错误转换为终端文本
 * @param value 工具事件中的原始值
 */
function formatToolValue(value: unknown): string {
	if (value instanceof Error) {
		return value.message;
	}

	return typeof value === "string" && value !== ""
		? value
		: inspect(value, {
				customInspect: false,
				depth: Number.POSITIVE_INFINITY,
				maxArrayLength: Number.POSITIVE_INFINITY,
				maxStringLength: Number.POSITIVE_INFINITY,
			});
}

/**
 * 用最新的工具事件生成一条展示记录
 * @param event 工具调用的当前状态
 * @param isRunning 本轮请求是否仍在运行
 */
function toToolMessage(event: TToolEvent, isRunning: boolean): IToolMessage {
	const pending: IToolMessage = {
		role: "tool",
		name: event.toolName,
		status: isRunning ? "执行中" : "未完成",
		input: formatToolValue(event.input),
	};
	switch (event.type) {
		case "tool-call":
			break;
		case "tool-result":
			return {
				...pending,
				status: event.preliminary === true ? pending.status : "已完成",
				detail: { label: event.preliminary === true ? "中间输出" : "输出", content: formatToolValue(event.output) },
			};
		case "tool-error":
			return { ...pending, status: "失败", detail: { label: "错误", content: formatToolValue(event.error) } };
	}

	return pending;
}

/**
 * 将当前工具状态写入本轮的最终展示记录
 * @param event 工具调用的最后一个事件
 */
function toFinishedToolMessage(event: TToolEvent): IToolMessage {
	return toToolMessage(event, false);
}

/**
 * 渲染对话中仍可更新的工具记录
 * @param event 工具调用的最新事件
 */
function renderLiveToolMessage(event: TToolEvent): ReactElement {
	return <MessageView key={event.toolCallId} message={toToolMessage(event, true)} />;
}

/**
 * 渲染交互式对话界面
 * @param config OpenAI 配置
 */
export function App({ config }: { config: IOpenAIConfig }): ReactElement {
	const { exit }: ReturnType<typeof useApp> = useApp();

	/** 对话历史 */
	const history: RefObject<ModelMessage[]> = useRef<ModelMessage[]>([]);
	/** 当前活跃的请求控制器 */
	const activeRequest: RefObject<AbortController | undefined> = useRef<AbortController>(undefined);

	/** 当前会话 ID */
	const [sessionId]: TState<string> = useState<string>(randomUUID);
	/** 当前消息列表 */
	const [messages, setMessages]: TState<TMessage[]> = useState<TMessage[]>([]);
	/** 当前正在流式生成的文本 */
	const [streamingText, setStreamingText]: TState<string | undefined> = useState<string>();
	/** 当前轮次各工具调用的最新事件，按调用顺序展示 */
	const [toolEvents, setToolEvents]: TState<TToolEvent[]> = useState<TToolEvent[]>([]);
	/** 当前消息的 token 用量 */
	const [usage, setUsage]: TState<ITokenUsageInfo | undefined> = useState<ITokenUsageInfo>();

	useEffect((): (() => void) => {
		return (): void => {
			activeRequest.current?.abort(); // 组件卸载时中止当前活跃的请求
		};
	}, []);

	/**
	 * 将不再变化的消息追加到终端历史
	 * @param entries 按显示顺序追加的消息
	 */
	function appendMessages(...entries: TMessageDraft[]): void {
		/**
		 * 为本批消息分配连续序号
		 * @param previous 当前历史消息
		 */
		function addEntries(previous: TMessage[]): TMessage[] {
			/**
			 * 为一条新消息分配序号
			 * @param entry 待追加的消息
			 * @param index 消息在本批中的索引
			 */
			function assignId(entry: TMessageDraft, index: number): TMessage {
				return { ...entry, id: previous.length + index };
			}

			return [...previous, ...entries.map(assignId)];
		}

		setMessages(addEntries);
	}

	/**
	 * 提交用户输入的消息
	 * @param prompt 用户输入
	 */
	async function submit(prompt: string): Promise<void> {
		// 如果已有活跃请求，忽略新的输入
		if (activeRequest.current) {
			return;
		}

		// 如果用户输入的是退出命令，直接退出程序
		const command: string = prompt.trim().toLowerCase();
		if (command === "exit" || command === "quit") {
			exit();
			return;
		}

		appendInputHistory(prompt);
		const controller: AbortController = new AbortController();
		activeRequest.current = controller;
		const nextHistory: ModelMessage[] = [...history.current, { role: "user", content: prompt }];
		const turnTools: Map<string, TToolEvent> = new Map();
		appendMessages({ role: "user", content: prompt });
		setStreamingText("");

		/**
		 * 按 ID 更新同一次工具调用，而不是为结果另起一条消息
		 * @param event 工具调用、结果或错误事件
		 */
		function handleToolEvent(event: TToolEvent): void {
			turnTools.set(event.toolCallId, event);
			setToolEvents([...turnTools.values()]);
		}

		/**
		 * 归档工具记录和本轮答复，保持模型历史与终端历史分离
		 * @param role 本轮答复的类型
		 * @param content 本轮答复文本
		 */
		function appendTurnMessage(role: "assistant" | "error", content: string): void {
			appendMessages(...Array.from(turnTools.values(), toFinishedToolMessage), { role, content });
		}

		try {
			// 运行代理并处理流式输出
			const runTurn: () => Promise<IRunResult> = (): Promise<IRunResult> =>
				runAgent(config, nextHistory, {
					onToken: (token): void => {
						setStreamingText((text): string => (text ?? "") + token);
					},
					onToolEvent: handleToolEvent,
					abortSignal: controller.signal,
				});

			// 通过 Laminar 观察运行结果（如果已初始化），否则直接运行
			const result: IRunResult = Laminar.initialized()
				? await observe({ name: "nano-cli-agent.turn", sessionId, ignoreInput: true, ignoreOutput: true }, runTurn)
				: await runTurn();

			if (controller.signal.aborted) {
				return;
			}

			history.current = [...nextHistory, { role: "assistant", content: result.text }];
			appendTurnMessage("assistant", result.text);
			setUsage(result.usage);
		} catch (error) {
			if (!controller.signal.aborted) {
				appendTurnMessage("error", error instanceof Error ? error.message : "请求失败，请重试。");
			}
		} finally {
			activeRequest.current = undefined;
			if (!controller.signal.aborted) {
				setToolEvents([]);
				setStreamingText(undefined);
			}
		}
	}

	return (
		<Box flexDirection="column">
			<MessageList model={config.modelName} messages={messages} />
			{toolEvents.map(renderLiveToolMessage)}
			{streamingText !== undefined && streamingText !== "" && (
				<MessageView message={{ role: "assistant", content: streamingText }} />
			)}
			{streamingText === "" && <Spinner />}
			<Input
				onSubmit={(prompt): void => {
					void submit(prompt);
				}}
				disabled={streamingText !== undefined}
			/>
			<TokenUsage usage={usage} contextWindow={config.contextWindow} />
		</Box>
	);
}
