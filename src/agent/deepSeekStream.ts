import { type EventSourceMessage, EventSourceParserStream } from "eventsource-parser/stream";

/** 与 AI SDK 的 SSE 解析器使用相同的单事件缓冲上限 */
const MAX_EVENT_SIZE: number = 64 * 1024 * 1024;

/**
 * 从未校验的事件数据中读取可修改的对象
 * @param value JSON 解析出的节点
 */
function jsonObject(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/**
 * 清理兼容网关工具参数增量中表示未知类型的空字符串
 * @param data 一条 SSE 事件的数据，包含普通分片或终止标记
 */
function normalizeChatEvent(data: string): string {
	// 原样交给 SDK 处理协议的结束标记，避免在正常结束时触发解析异常
	if (data === "[DONE]") {
		return data;
	}

	let chunk: unknown;
	try {
		chunk = JSON.parse(data);
	} catch {
		// 无效 JSON 原样交给 SDK，保留响应格式错误的诊断
		return data;
	}

	const choices: unknown = jsonObject(chunk)?.["choices"];
	if (!Array.isArray(choices)) {
		return data;
	}

	let changed: boolean = false;
	for (const choice of choices as readonly unknown[]) {
		const delta: Record<string, unknown> | undefined = jsonObject(jsonObject(choice)?.["delta"]);
		const toolCalls: unknown = delta?.["tool_calls"];
		if (!Array.isArray(toolCalls)) {
			continue;
		}

		for (const toolCall of toolCalls as readonly unknown[]) {
			const call: Record<string, unknown> | undefined = jsonObject(toolCall);
			if (call?.["type"] === "") {
				delete call["type"];
				changed = true;
			}
		}
	}

	return changed ? JSON.stringify(chunk) : data;
}

/**
 * 重新编码一条事件并保留事件名称、ID 和多行数据
 * @param event 已解析的 SSE 消息
 * @param stream 用于传递文本事件的流控制器
 */
function encodeChatEvent(event: EventSourceMessage, stream: TransformStreamDefaultController<string>): void {
	const name: string = event.event === undefined ? "" : `event: ${event.event}\n`;
	const id: string = event.id === undefined ? "" : `id: ${event.id}\n`;
	const data: string = normalizeChatEvent(event.data).replaceAll("\n", "\ndata: ");
	stream.enqueue(`${name}${id}data: ${data}\n\n`);
}

/**
 * 流式修正兼容 DeepSeek 网关的工具分片，只处理成功的 SSE 响应
 * @param response 模型网关返回的原始响应
 */
export function normalizeCompatibleDeepSeekStream(response: Response): Response {
	const contentType: string | undefined = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
	if (!response.ok || !response.body || contentType !== "text/event-stream") {
		return response;
	}

	// SSE 解析器处理跨网络分块的编码、换行和注释，交给 SDK 的仍是 SSE 字节流
	const body: ReadableStream<Uint8Array> = response.body.pipeThrough(new TextDecoderStream())
		.pipeThrough(new EventSourceParserStream({ maxBufferSize: MAX_EVENT_SIZE }))
		.pipeThrough(new TransformStream({ transform: encodeChatEvent }))
		.pipeThrough(new TextEncoderStream());
	const headers: Headers = new Headers(response.headers);
	headers.delete("content-length");
	return new Response(body, { status: response.status, statusText: response.statusText, headers });
}
