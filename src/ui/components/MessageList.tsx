import { stripVTControlCharacters } from "node:util";

import { Box, Static, Text } from "ink";
import type { ReactElement } from "react";

interface ITextMessage {
	/** 消息的来源或用途 */
	role: "user" | "assistant" | "error" | "cancelled";
	/** 要在终端显示的文本 */
	content: string;
}

interface IToolDetail {
	/** 区分最终输出、中间输出和执行错误 */
	label: "输出" | "中间输出" | "错误";
	/** 工具返回的内容或错误文本 */
	content: string;
}

export interface IToolMessage {
	/** 将该记录渲染为工具调用 */
	role: "tool";
	/** 被调用的工具名称 */
	name: string;
	/** 当前工具执行状态 */
	status: "执行中" | "未完成" | "已完成" | "失败";
	/** 发送给工具的参数文本 */
	input: string;
	/** 尚未收到工具结果时省略 */
	detail?: IToolDetail;
}

export type TMessageDraft = ITextMessage | IToolMessage;

export type TMessage = TMessageDraft & {
	/** 消息在会话记录中的唯一序号 */
	id: number;
};

interface IMessageLabel {
	/** 终端显示的消息标题 */
	readonly title: string;
	/** 标记消息类型的终端颜色 */
	readonly color: string;
}

const labels: Readonly<Record<ITextMessage["role"], IMessageLabel>> = {
	user: { title: "你", color: "cyan" },
	assistant: { title: "助手", color: "green" },
	error: { title: "请求失败", color: "red" },
	cancelled: { title: "已取消", color: "yellow" },
};

interface IToolValueProps {
	/** 标识参数、结果或错误的标签 */
	label: "输入" | IToolDetail["label"];
	/** 允许换行的值文本 */
	content: string;
}

/**
 * 将工具参数或结果放在单独一行，续行与值对齐
 * @param props 标签与值
 */
function ToolValue({ label, content }: IToolValueProps): ReactElement {
	return (
		<Box gap={1}>
			<Box flexShrink={0}>
				<Text dimColor>{label}</Text>
			</Box>
			<Text>{stripVTControlCharacters(content)}</Text>
		</Box>
	);
}

interface IMessageViewProps {
	/** 要显示的消息 */
	message: TMessageDraft;
}

/**
 * 按消息类型渲染正文或工具输入输出
 * @param props 要显示的消息
 */
export function MessageView({ message }: IMessageViewProps): ReactElement {
	if (message.role === "tool") {
		return (
			<Box flexDirection="column" marginBottom={1} paddingLeft={2}>
				<Text>
					<Text bold color="yellow">{stripVTControlCharacters(message.name)}</Text>
					<Text color={message.status === "失败" ? "red" : "gray"}> · {message.status}</Text>
				</Text>
				<ToolValue label="输入" content={message.input} />
				{message.detail && <ToolValue label={message.detail.label} content={message.detail.content} />}
			</Box>
		);
	}

	const { color, title }: IMessageLabel = labels[message.role];
	const userSpacing: number = message.role === "user" ? 1 : 0;
	return (
		<Box flexDirection="column" marginBottom={userSpacing} paddingTop={userSpacing}>
			<Text bold color={color}>
				{title}
			</Text>
			<Text>{stripVTControlCharacters(message.content)}</Text>
		</Box>
	);
}

interface IMessageListProps {
	/** 顶部显示的模型名称 */
	model: string;
	/** 已经定稿的终端消息 */
	messages: TMessage[];
}

/**
 * 将标题与已完成的消息写入终端历史
 * @param props 模型名称与定稿消息
 */
export function MessageList({ model, messages }: IMessageListProps): ReactElement {
	/**
	 * 渲染历史条目，首条固定为会话标题
	 * @param message 历史消息，省略时渲染标题
	 */
	function renderEntry(message: TMessage | undefined): ReactElement {
		return message ? (
			<MessageView key={message.id} message={message} />
		) : (
			<Box key="header" flexDirection="column">
				<Text bold color="cyan">
					Nano CLI Agent · {stripVTControlCharacters(model)}
				</Text>
				<Text dimColor>Enter 发送 · Esc 取消本轮 · exit、quit 或 Ctrl+C 退出</Text>
			</Box>
		);
	}

	return <Static items={[undefined, ...messages]}>{renderEntry}</Static>;
}
