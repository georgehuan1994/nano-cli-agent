import type {
	AssistantContent, FinishReason, ModelMessage, StreamTextResult, ToolSet, TypedToolCall,
} from "ai";
import { z } from "zod";

import type { TToolEvent } from "./runAgent.js";

type TCall = TypedToolCall<ToolSet>;

const frames = {
	/** Chat 工具 ID 可以在首个参数分片后省略 */
	chat: z.object({
		choices: z.array(z.object({ delta: z.object({
			tool_calls: z.array(z.object({
				index: z.int().nonnegative(), id: z.string().nullish(),
				function: z.object({ name: z.string().nullish() }).nullish(),
			})).nullish(),
		}).nullish() })),
	}),
	/** Responses 以输出项序号确定声明顺序 */
	item: z.object({
		output_index: z.int().nonnegative(), item: z.object({ type: z.literal("function_call"), call_id: z.string() }),
	}),
} satisfies Record<string, z.ZodType>;

/**
 * SDK 可能合并重复 ID 或为缺失的 ID 自动编号，先核对原始声明与参数续片
 * @param raw 当前一帧的协议数据，不保存原文
 * @param identities 本步各输出位置对应的网关调用 ID
 */
function validFrame(raw: unknown, identities: Map<number, string>): boolean {
	if (!(raw instanceof Object)) {
		return true;
	}

	if ("type" in raw && raw.type === "response.incomplete") {
		return false;
	}

	if ("choices" in raw) {
		const chunk: ReturnType<typeof frames.chat.safeParse> = frames.chat.safeParse(raw);
		if (!chunk.success) {
			return false;
		}

		for (const { index, id, function: fn } of chunk.data.choices[0]?.delta?.tool_calls ?? []) {
			if (typeof id !== "string" || id.trim() === "") {
				if (!identities.has(index)) {
					return false;
				}
			} else if (identities.has(index) && (identities.get(index) !== id || (fn?.name?.trim() ?? "") !== "")) {
				return false;
			} else {
				identities.set(index, id);
			}
		}
	} else if ("type" in raw && raw.type === "response.output_item.added") {
		const item: z.infer<typeof frames.item> | undefined = frames.item.safeParse(raw).data;
		if (item !== undefined) {
			if (identities.has(item.output_index)) {
				return false;
			}

			identities.set(item.output_index, item.item.call_id);
		}
	}

	return true;
}

interface IModelStep {
	/** SDK 解码并保留的助手正文和原始协议选项 */
	readonly messages: ModelMessage[];
	/** 按开始声明的顺序排列的本地调用 */
	readonly calls: TCall[];
	/** 未完成时不允许调用本地工具或提交历史 */
	readonly failure?: string;
}

/**
 * 按协议结束原因检查本步能否进入工具调度或答复提交
 * @param reason SDK 统一的结束原因
 * @param count 完整工具调用数
 */
function finishFailure(reason: FinishReason, count: number): string | undefined {
	switch (reason) {
		case "stop":
			return undefined;
		case "tool-calls":
			return count === 0 ? "模型要求调用工具，但没有交回完整调用。" : undefined;
		case "length":
			return "模型输出已截断，本轮未完成。";
		case "content-filter":
			return "模型输出被过滤，本轮未完成。";
		case "error":
		case "other":
		case "unknown":
			break;
	}

	return "网关未返回有效的结束原因，本轮未完成。";
}

/**
 * 按工具参数开始顺序排列消息内的调用，保留正文和推理原有的位置
 * @param messages SDK 收齐本步后返回的消息
 * @param order 工具开始声明时的序号
 */
function orderedMessages(messages: readonly ModelMessage[], order: ReadonlyMap<string, number>): ModelMessage[] {
	const result: ModelMessage[] = [];
	for (const message of messages) {
		// 无 execute 时 SDK 仍会合成参数错误结果，本地调度负责为每个 ID 统一回交一次
		if (message.role === "tool") {
			continue;
		}

		if (message.role !== "assistant" || typeof message.content === "string" || order.size < 2) {
			result.push(message);
			continue;
		}

		const content: Exclude<AssistantContent, string> = [...message.content];
		const slots: number[] = [];
		const calls: Extract<(typeof content)[number], { type: "tool-call" }>[] = [];
		for (const [index, part] of content.entries()) {
			if (part.type === "tool-call" && order.has(part.toolCallId)) {
				slots.push(index);
				calls.push(part);
			}
		}

		for (const call of calls) {
			const index: number | undefined = slots[order.get(call.toolCallId) ?? -1];
			if (index !== undefined) {
				content[index] = call;
			}
		}

		result.push({ ...message, content });
	}

	return result;
}

/**
 * 消费单步流，在完整结束之前不派发本地工具
 * @param result 只附带工具声明的模型流
 * @param onToken 只用于当前显示的文本增量
 * @param onProviderEvent 已由网关执行的工具事件
 */
export async function readModelStep(
	result: StreamTextResult<ToolSet, never>, onToken: (text: string) => void,
	onProviderEvent?: (event: TToolEvent) => void,
): Promise<IModelStep> {
	const order: Map<string, number> = new Map();
	const completed: Map<string, TCall> = new Map();
	const identities: Map<number, string> = new Map();
	let broken: boolean = false;
	for await (const part of result.fullStream) {
		if (part.type === "raw") {
			broken ||= !validFrame(part.rawValue, identities);
		} else if (part.type === "text-delta") {
			onToken(part.text);
		} else if (part.type === "tool-input-start" && part.providerExecuted !== true) {
			if (order.has(part.id)) {
				broken = true;
			}

			order.set(part.id, order.size);
		} else if (part.type === "tool-call" || part.type === "tool-result" || part.type === "tool-error") {
			if (part.providerExecuted === true) {
				onProviderEvent?.(part);
			} else if (part.type === "tool-call") {
				const id: string = part.toolCallId;
				// JSON 残片和重复身份无法安全配对，合法 JSON 的参数错误由调度器返回
				if (id.trim() === "" || part.toolName.trim() === "" || completed.has(id) ||
					(part.invalid === true && typeof part.input === "string")) {
					broken = true;
				}

				if (!order.has(id)) {
					order.set(id, order.size);
				}

				completed.set(id, part);
			}
		} else if (part.type === "error") {
			throw part.error;
		} else if (part.type === "abort") {
			throw new Error("模型请求已取消。");
		}
	}

	const failure: string | undefined = finishFailure(await result.finishReason, completed.size);
	if (identities.size > 0) {
		// 以协议中的 index 为准，防止参数解析先后影响执行顺序
		order.clear();

		/**
		 * 按数字顺序排列原始输出槽位
		 * @param left 左侧槽位
		 * @param right 右侧槽位
		 */
		function byIndex(left: number, right: number): number {
			return left - right;
		}

		for (const index of [...identities.keys()].sort(byIndex)) {
			const id: string | undefined = identities.get(index);
			if (id === undefined || order.has(id) || !completed.has(id)) {
				broken = true;
				break;
			}

			order.set(id, order.size);
		}
	}

	if (failure !== undefined || broken || order.size !== completed.size) {
		return { messages: [], calls: [], failure: failure ?? "工具调用重复或不完整，已停止执行本批操作。" };
	}

	const calls: TCall[] = [];
	for (const id of order.keys()) {
		const call: TCall | undefined = completed.get(id);
		if (call !== undefined) {
			calls.push(call);
		}
	}

	return { calls, messages: orderedMessages((await result.response).messages, order) };
}
