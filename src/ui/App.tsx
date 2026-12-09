import { randomUUID } from "node:crypto";
import { inspect, stripVTControlCharacters } from "node:util";

import { Laminar, observe } from "@lmnr-ai/lmnr";
import { Box, Text, useApp } from "ink";
import { type ReactElement, type RefObject, useEffect, useRef, useState } from "react";

import { captureToolText, SessionHistory } from "../agent/context/sessionHistory.js";
import type { ExecutionSession } from "../agent/execution/session.js";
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
	let formatted: string;
	if (value instanceof Error) {
		formatted = value.message;
	} else if (typeof value === "string" && value !== "") {
		formatted = value;
	} else {
		formatted = inspect(value, {
			customInspect: false,
			depth: Number.POSITIVE_INFINITY,
			maxArrayLength: Number.POSITIVE_INFINITY,
			maxStringLength: Number.POSITIVE_INFINITY,
		});
	}

	const captured: ReturnType<typeof captureToolText> = captureToolText(formatted);
	return captured.truncated ? `${captured.text}\n[显示已截断]` : captured.text;
}

/**
 * 用最新的工具事件生成一条展示记录
 * @param event 工具调用的当前状态
 */
function toToolMessage(event: TToolEvent): IToolMessage {
	const pending: IToolMessage = {
		role: "tool",
		name: event.toolName,
		status: "执行中",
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
 * @param message 该调用最后一次显示的状态
 */
function toFinishedToolMessage(message: IToolMessage): IToolMessage {
	return message.status === "执行中" ? { ...message, status: "未完成" } : message;
}

/**
 * 渲染对话中仍可更新的工具记录
 * @param entry 工具调用 ID 和已限制长度的显示记录
 */
function renderLiveToolMessage([id, message]: [string, IToolMessage]): ReactElement {
	return <MessageView key={id} message={message} />;
}

/** 为当前交互会话创建空档案 */
function createSessionHistory(): SessionHistory {
	return new SessionHistory();
}

interface IAppProps {
	/** OpenAI 网关配置 */
	config: IOpenAIConfig;
	/** 当前 CLI 管理的执行会话 */
	executionSession?: ExecutionSession;
}

/**
 * 渲染交互式对话界面
 * @param props 网关配置和可用的执行会话
 */
export function App({ config, executionSession }: IAppProps): ReactElement {
	const { exit }: ReturnType<typeof useApp> = useApp();

	/** 供 Agent 跨轮使用的会话档案 */
	const [history]: TState<SessionHistory> = useState<SessionHistory>(createSessionHistory);
	/** 当前活跃的请求控制器 */
	const activeRequest: RefObject<AbortController | undefined> = useRef<AbortController>(undefined);

	/** 当前会话 ID */
	const [sessionId]: TState<string> = useState<string>(randomUUID);
	/** 当前消息列表 */
	const [messages, setMessages]: TState<TMessage[]> = useState<TMessage[]>([]);
	/** 当前正在流式生成的文本 */
	const [streamingText, setStreamingText]: TState<string | undefined> = useState<string>();
	/** 当前轮次各工具调用的最新事件，按调用顺序展示 */
	const [toolMessages, setToolMessages]: TState<[string, IToolMessage][]> = useState<[string, IToolMessage][]>([]);
	/** 当前消息的 token 用量 */
	const [usage, setUsage]: TState<ITokenUsageInfo | undefined> = useState<ITokenUsageInfo>();
	/** 最近一次本地权限命令的结果 */
	const [permissionStatus, setPermissionStatus]: TState<string | undefined> = useState<string>();

	/** 中止当前轮次并保留此前已完成的会话 */
	function cancelTurn(): void {
		activeRequest.current?.abort();
	}

	/** 在卸载时中止请求并解除其对界面状态的所有权 */
	function bindRequestLifetime(): () => void {
		/** 避免模型和工具在终端退出后继续执行 */
		function dispose(): void {
			activeRequest.current?.abort();
			activeRequest.current = undefined;
		}

		return dispose;
	}

	useEffect(bindRequestLifetime, []);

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
	 * 将权限命令直接交给执行会话
	 * @param args 权限命令的范围参数
	 */
	async function handlePermissionCommand(args: readonly string[]): Promise<void> {
		if (args.length !== 1 || args[0] !== "workspace") {
			setPermissionStatus("可用权限命令为 /permissions workspace。");
			return;
		}

		if (executionSession === undefined) {
			setPermissionStatus("当前会话没有可收回的执行权限。");
			return;
		}

		try {
			const cleanup: Promise<void> = executionSession.revokeHost();
			setPermissionStatus("当前写入范围为 workspace，正在回收宿主作业。");
			await cleanup;
			setPermissionStatus("当前写入范围为 workspace，宿主权限已收回。");
		} catch {
			setPermissionStatus("当前写入范围为 workspace，部分宿主作业回收失败。");
		}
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

		const [name, ...args]: string[] = command.split(/\s+/u);
		if (name === "/permissions") {
			// 只由真实用户输入变更权限，控制命令留在本地界面
			await handlePermissionCommand(args);
			return;
		}

		appendInputHistory(prompt);
		const controller: AbortController = new AbortController();
		activeRequest.current = controller;
		const turnTools: Map<string, IToolMessage> = new Map();
		appendMessages({ role: "user", content: prompt });
		setStreamingText("");

		/**
		 * 按 ID 更新同一次工具调用，而不是为结果另起一条消息
		 * @param event 工具调用、结果或错误事件
		 */
		function handleToolEvent(event: TToolEvent): void {
			turnTools.set(event.toolCallId, toToolMessage(event));
			setToolMessages([...turnTools]);
		}

		/**
		 * 归档工具记录和本轮答复，保持模型历史与终端历史分离
		 * @param role 本轮答复的类型
		 * @param content 本轮答复文本
		 */
		function appendTurnMessage(role: "assistant" | "error" | "cancelled", content: string): void {
			appendMessages(...Array.from(turnTools.values(), toFinishedToolMessage), { role, content });
		}

		try {
			/**
			 * 将新 token 追加到当前显示的回复
			 * @param token 本次流输出的文本
			 */
			function showToken(token: string): void {
				/**
				 * 合并流式更新并保留已经显示的文本
				 * @param text 此前显示的回复
				 */
				function appendToken(text: string | undefined): string {
					return (text ?? "") + token;
				}

				setStreamingText(appendToken);
			}

			/** 在当前会话运行一次可取消的对话 */
			function runTurn(): Promise<IRunResult> {
				return runAgent(config, history, prompt, {
					onToken: showToken,
					onToolEvent: handleToolEvent,
					abortSignal: controller.signal,
					...(executionSession === undefined ? {} : { executionSession }),
				});
			}

			// 通过 Laminar 观察运行结果（如果已初始化），否则直接运行
			const result: IRunResult = Laminar.initialized()
				? await observe({ name: "nano-cli-agent.turn", sessionId, ignoreInput: true, ignoreOutput: true }, runTurn)
				: await runTurn();

			if (activeRequest.current !== controller) {
				return;
			}

			appendTurnMessage("assistant", result.text);
			setUsage(result.usage);
		} catch (error) {
			if (activeRequest.current === controller) {
				if (controller.signal.aborted) {
					appendTurnMessage("cancelled", "可以继续输入，先前的会话记录已保留。");
				} else {
					appendTurnMessage("error", error instanceof Error ? error.message : "请求失败，请重试。");
				}
			}
		} finally {
			if (activeRequest.current === controller) {
				activeRequest.current = undefined;
				setToolMessages([]);
				setStreamingText(undefined);
			}
		}
	}

	return (
		<Box flexDirection="column">
			<MessageList model={config.modelName} messages={messages} />
			{executionSession !== undefined && (
				<Box flexDirection="column">
					<Text dimColor>工作区 {stripVTControlCharacters(executionSession.workspaceRoot)}</Text>
					<Text dimColor>
						写入范围 {executionSession.scope}{executionSession.available ? "" : " · 本地执行后端不可用"}
					</Text>
					{executionSession.available && (
						<Text dimColor>支持受限写入的目录在首次执行时会设置常驻 ACL 和 Low 完整性标签。</Text>
					)}
				</Box>
			)}
			{permissionStatus !== undefined && <Text dimColor>{permissionStatus}</Text>}
			{toolMessages.map(renderLiveToolMessage)}
			{streamingText !== undefined && streamingText !== "" && (
				<MessageView message={{ role: "assistant", content: streamingText }} />
			)}
			{streamingText === "" && <Spinner />}
			<Input
				onCancel={cancelTurn}
				onSubmit={(prompt): void => {
					void submit(prompt);
				}}
				disabled={streamingText !== undefined}
			/>
			<TokenUsage usage={usage} contextWindow={config.contextWindow} />
		</Box>
	);
}
