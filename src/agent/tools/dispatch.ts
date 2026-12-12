import type { ModelMessage, ToolModelMessage, ToolSet, TypedToolCall } from "ai";
import { z } from "zod";

import type { TToolEvent } from "../runAgent.js";
import type { TurnBudget } from "../turnBudget.js";
import { isParallelRead } from "./catalog.js";

type TCall = TypedToolCall<ToolSet>;
type TResult = ToolModelMessage["content"][number];

const READ_LIMIT: number = 4;

/**
 * SDK 只接收声明，不能在参数流尚未结束时执行本地动作
 * @param tools 本轮启用的工具及真实处理器
 */
export function modelTools(tools: ToolSet): ToolSet {
	const declarations: ToolSet = {};
	for (const [name, definition] of Object.entries(tools)) {
		if (definition.type === "provider-defined") {
			declarations[name] = definition;
		} else {
			declarations[name] = {
				...(definition.description === undefined ? {} : { description: definition.description }),
				inputSchema: definition.inputSchema,
			};
		}
	}

	return declarations;
}

/**
 * 按模型顺序划分相邻查询批次，写入、作业控制和其他状态变更逐项执行
 * @param calls 经 SDK 解码的完整本地调用
 * @param tools 仅本轮可见的处理器
 * @param messages 当前模型步骤的输入
 * @param abortSignal 轮次取消或活动时间耗尽的信号
 * @param onEvent 实时传递已派发的调用和结局
 * @param budget 实际派发前再次核对活动时间
 */
export async function dispatchTools(
	calls: readonly TCall[], tools: ToolSet, messages: ModelMessage[], abortSignal: AbortSignal,
	onEvent: (event: TToolEvent) => void, budget?: TurnBudget,
): Promise<ToolModelMessage> {
	const ids: Set<string> = new Set();
	let waiting: boolean = false;
	for (const call of calls) {
		if (call.providerExecuted === true || ids.has(call.toolCallId) || call.toolCallId.trim() === "" ||
			call.toolName.trim() === "") {
			throw new Error("工具批次包含无法配对的调用。");
		}

		ids.add(call.toolCallId);
	}

	/**
	 * 可配对的参数或执行错误也产生且仅产生一条工具回复
	 * @param call 由当前步骤选中的单次调用
	 */
	async function execute(call: TCall): Promise<TResult> {
		const { input, toolCallId, toolName }: TCall = call;
		const definition: ToolSet[string] | undefined = Object.hasOwn(tools, toolName) ? tools[toolName] : undefined;
		/**
		 * 避免把原始异常、无效参数和凭据交回模型
		 * @param message 当前调用的短反馈
		 */
		function fail(message: string): TResult {
			onEvent({ type: "tool-error", toolName, toolCallId, input, error: new Error(message) });
			return { type: "tool-result", toolName, toolCallId, output: { type: "error-text", value: message } };
		}

		abortSignal.throwIfAborted();
		budget?.checkActivity();
		onEvent(call);
		if (waiting) {
			return fail("上一个 waitForExit 尚未确认作业结算，本次未执行。请先核对作业状态，再请求依赖结果的操作。");
		}

		if (definition?.execute === undefined || !(definition.inputSchema instanceof z.ZodType)) {
			return fail("本轮未开放该工具，请根据当前工具清单选择。");
		}

		const parsed: z.ZodSafeParseResult<unknown> = definition.inputSchema.safeParse(input);
		if (call.invalid === true || !parsed.success) {
			return fail("工具参数无效，请按声明检查必填字段、类型和范围。");
		}

		abortSignal.throwIfAborted();
		budget?.checkActivity();
		let output: unknown;
		try {
			output = await definition.execute(parsed.data, { toolCallId, messages, abortSignal });
		} catch (error) {
			// 搜索适配器已将网关响应替换为可公开的服务与鉴权提示
			return fail(toolName === "webSearch" && error instanceof Error
				? error.message : "工具执行失败，请先核对当前状态再决定下一步。");
		}

		onEvent({ type: "tool-result", toolName, toolCallId, input, output });
		return {
			type: "tool-result", toolName, toolCallId,
			output: typeof output === "string" ? { type: "text", value: output }
				: { type: "json", value: output as Extract<TResult["output"], { type: "json" }>["value"] },
		};
	}

	const content: TResult[] = [];
	const pending: Promise<TResult>[] = [];
	/** 即使其中一个读取被取消，也等其余已派发任务结算后再退出 */
	async function drain(): Promise<void> {
		if (pending.length === 0) {
			return;
		}

		const results: PromiseSettledResult<TResult>[] = await Promise.allSettled(pending);
		pending.length = 0;
		for (const result of results) {
			if (result.status === "rejected") {
				throw result.reason;
			}

			content.push(result.value);
		}
	}

	for (const call of calls) {
		const parallel: boolean = isParallelRead(call.toolName);
		if (pending.length >= READ_LIMIT || !parallel) {
			await drain();
		}

		if (abortSignal.aborted) {
			break;
		}

		if (parallel) {
			pending.push(execute(call));
		} else {
			const result: TResult = await execute(call);
			content.push(result);
			// 显式要求结算后再继续时，软等待超时或作业不存在均不能让后续读取误用旧产物
			if (call.toolName === "writeStdin" && call.input instanceof Object &&
				"waitForExit" in call.input && call.input.waitForExit === true) {
				const value: TResult["output"]["value"] = result.output.value;
				const status: unknown = value instanceof Object && "status" in value ? value["status"] : undefined;
				waiting = status !== "exited" && status !== "timed_out" && status !== "stopped" && status !== "spawn_failed";
			}
		}
	}

	await drain();
	abortSignal.throwIfAborted();
	return { role: "tool", content };
}
