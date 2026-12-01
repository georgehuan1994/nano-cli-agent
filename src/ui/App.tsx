import { randomUUID } from "node:crypto";

import { Laminar, observe } from "@lmnr-ai/lmnr";
import type { ModelMessage } from "ai";
import { Box, useApp } from "ink";
import { type ReactElement, type RefObject, useEffect, useRef, useState } from "react";

import { type IRunResult, runAgent } from "../agent/runAgent.js";
import type { IOpenAIConfig, ITokenUsageInfo } from "../types.js";
import { Input } from "./components/Input.js";
import { type IMessage, MessageList, MessageView } from "./components/MessageList.js";
import { Spinner } from "./components/Spinner.js";
import { TokenUsage } from "./components/TokenUsage.js";
import type { TState } from "./types.js";

export function App({ config }: { config: IOpenAIConfig }): ReactElement {
	const { exit }: ReturnType<typeof useApp> = useApp();

	/** 对话历史 */
	const history: RefObject<ModelMessage[]> = useRef<ModelMessage[]>([]);
	/** 当前活跃的请求控制器 */
	const activeRequest: RefObject<AbortController | undefined> = useRef<AbortController>(undefined);

	/** 当前会话 ID */
	const [sessionId]: TState<string> = useState<string>(randomUUID);
	/** 当前消息列表 */
	const [messages, setMessages]: TState<IMessage[]> = useState<IMessage[]>([]);
	/** 当前正在流式生成的文本 */
	const [streamingText, setStreamingText]: TState<string | undefined> = useState<string>();
	/** 当前消息的 token 用量 */
	const [usage, setUsage]: TState<ITokenUsageInfo | undefined> = useState<ITokenUsageInfo>();

	useEffect((): (() => void) => {
		return (): void => {
			activeRequest.current?.abort(); // 组件卸载时中止当前活跃的请求
		};
	}, []);

	/** 向消息列表追加一条消息 */
	function appendMessage(role: IMessage["role"], content: string): void {
		setMessages((previous): IMessage[] => [...previous, { id: previous.length, role, content }]);
	}

	/** 提交用户输入的消息 */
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

		const controller: AbortController = new AbortController();
		activeRequest.current = controller;
		const nextHistory: ModelMessage[] = [...history.current, { role: "user", content: prompt }];
		appendMessage("user", prompt);
		setStreamingText("");

		try {
			// 运行代理并处理流式输出
			const runTurn: () => Promise<IRunResult> = (): Promise<IRunResult> =>
				runAgent(config, nextHistory, {
					onToken: (token): void => {
						setStreamingText((text): string => (text ?? "") + token);
					},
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
			appendMessage("assistant", result.text);
			setUsage(result.usage);
		} catch (error) {
			if (!controller.signal.aborted) {
				appendMessage("error", error instanceof Error ? error.message : "请求失败，请重试。");
			}
		} finally {
			activeRequest.current = undefined;
			if (!controller.signal.aborted) {
				setStreamingText(undefined);
			}
		}
	}

	return (
		<Box flexDirection="column">
			<MessageList model={config.modelName} messages={messages} />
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
