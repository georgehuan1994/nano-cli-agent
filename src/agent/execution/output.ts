import { StringDecoder } from "node:string_decoder";

import type { IExecutionOutputChunk, IExecutionOutputPage, TOutputChannel } from "./types.js";

/** 单个作业保留的输出字节上限 */
const MAX_LOG_BYTES: number = 256 * 1024;
/** 每页输出的文本字节上限 */
const MAX_PAGE_BYTES: number = 16 * 1024;
/** 交替产生大量极小输出时，限制工具结果中的分段数量 */
const MAX_PAGE_CHUNKS: number = 128;
/** 日志内部的分段上限，避免修剪窗口时反复复制大缓冲区 */
const LOG_CHUNK_BYTES: number = 4 * 1024;
/** 限制逐字节交替输出时需要保留的通道元数据 */
const MAX_LOG_CHUNKS: number = 8192;

/**
 * 定位日志中常见的失败线索，作为预览的优先位置，不据此判定作业成败
 * @param text 经过终端控制字符过滤的日志或历史工具文本
 */
export function diagnosticIndex(text: string): number {
	return text.search(/error|failed|failure|fatal|panic|exception|assertion|traceback|expected:|错误|失败|异常/iu);
}

interface IBufferedChunk {
	/** 原始输出通道 */
	readonly channel: TOutputChannel;
	/** 已过安全过滤、首尾都落在 UTF-8 字符边界上的缓冲区 */
	readonly bytes: Buffer;
}

type TVtState = "text" | "escape" | "escapeIntermediate" | "csi" | "string" | "stringEscape";

/**
 * 检查字符是否可以作为工具文本返回
 * @param code 字符的首个 UTF-16 编码单元
 */
function isSafeText(code: number): boolean {
	return code === 0x09 || code === 0x0a || (code >= 0x20 && (code < 0x7f || code > 0x9f)
		&& !(code >= 0x202a && code <= 0x202e) && !(code >= 0x2066 && code <= 0x2069));
}

class OutputDecoder {
	private readonly utf8: StringDecoder = new StringDecoder("utf8");
	private state: TVtState = "text";

	/**
	 * 拼合跨回调的 UTF-8 字符和 VT 序列
	 * @param bytes 后端当前提供的原始字节
	 */
	public write(bytes: Uint8Array): string {
		return this.safeText(this.utf8.write(bytes));
	}

	/** 结算通道并消费最后的 UTF-8 残留 */
	public end(): string {
		return this.safeText(this.utf8.end());
	}

	/**
	 * 剥离控制序列，避免其跨数据块或分页边界出现在工具结果中
	 * @param text 已拼合成完整字符的通道输出
	 */
	private safeText(text: string): string {
		let output: string = "";
		for (const symbol of text) {
			const code: number = symbol.charCodeAt(0);
			if (this.state === "text") {
				if (code === 0x1b) {
					this.state = "escape";
				} else if (code === 0x9b) {
					this.state = "csi";
				} else if (code === 0x90 || code === 0x98 || (code >= 0x9d && code <= 0x9f)) {
					this.state = "string";
				} else if (isSafeText(code)) {
					output += symbol;
				}

				continue;
			}

			this.advance(code);
		}

		return output;
	}

	/**
	 * 按 VT 序列种类跳过控制参数直到终止符
	 * @param code 当前字符的首个 UTF-16 编码单元
	 */
	private advance(code: number): void {
		if (code === 0x18 || code === 0x1a || code === 0x9c) {
			this.state = "text";
			return;
		}

		switch (this.state) {
			case "string":
				if (code === 0x07) {
					this.state = "text";
				} else if (code === 0x1b) {
					this.state = "stringEscape";
				}

				break;
			case "stringEscape":
				this.state = code === 0x5c || code === 0x07 ? "text" : code === 0x1b ? "stringEscape" : "string";
				break;
			case "csi":
				if (code === 0x1b) {
					this.state = "escape";
				} else if (code >= 0x40 && code <= 0x7e) {
					this.state = "text";
				}

				break;
			case "escape":
				if (code === 0x5b) {
					this.state = "csi";
				} else if (code === 0x50 || code === 0x58 || code === 0x5d || code === 0x5e || code === 0x5f) {
					this.state = "string";
				} else if (code >= 0x20 && code <= 0x2f) {
					this.state = "escapeIntermediate";
				} else if (code !== 0x1b) {
					this.state = "text";
				}

				break;
			case "escapeIntermediate":
				if (code === 0x1b) {
					this.state = "escape";
				} else if (code < 0x20 || code > 0x2f) {
					this.state = "text";
				}

				break;
			case "text":
				break;
		}
	}
}

/**
 * 检查指定位置是否在多字节字符的内部
 * @param bytes UTF-8 缓冲区
 * @param offset 待检查的字节位置
 */
function isContinuation(bytes: Buffer, offset: number): boolean {
	const value: number | undefined = bytes[offset];
	return value !== undefined && (value & 0xc0) === 0x80;
}

/**
 * 前移至完整字符的起点
 * @param bytes UTF-8 缓冲区
 * @param offset 允许保留的字节位置
 */
function boundaryBefore(bytes: Buffer, offset: number): number {
	let boundary: number = offset;
	while (isContinuation(bytes, boundary)) {
		boundary -= 1;
	}

	return boundary;
}

/**
 * 后移至下一个可独立解码的字符起点
 * @param bytes UTF-8 缓冲区
 * @param offset 首个可能保留的字节位置
 */
function boundaryAfter(bytes: Buffer, offset: number): number {
	let boundary: number = offset;
	while (isContinuation(bytes, boundary)) {
		boundary += 1;
	}

	return boundary;
}

/** 为作业保留有界的安全文本，游标以过滤后的 UTF-8 字节为单位 */
export class ExecutionOutput {
	private readonly decoders: Record<TOutputChannel, OutputDecoder> = {
		stdout: new OutputDecoder(),
		stderr: new OutputDecoder(),
		terminal: new OutputDecoder(),
	};

	private entries: (IBufferedChunk | undefined)[] = [];
	private head: number = 0;
	private retainedBytes: number = 0;
	private writtenBytes: number = 0;

	/** 日志当前可以读取的首字节位置 */
	public get startCursor(): number {
		return this.writtenBytes - this.retainedBytes;
	}

	/** 下一段输出开始的绝对字节位置 */
	public get endCursor(): number {
		return this.writtenBytes;
	}

	/**
	 * 接收后端输出，独立处理各通道的编码和控制序列
	 * @param channel 输出通道
	 * @param bytes 后端写入的原始数据
	 */
	public append(channel: TOutputChannel, bytes: Uint8Array): void {
		this.appendText(channel, this.decoders[channel].write(bytes));
	}

	/** 结算各通道中仍未完成的 UTF-8 字符 */
	public finish(): void {
		this.appendText("stdout", this.decoders.stdout.end());
		this.appendText("stderr", this.decoders.stderr.end());
		this.appendText("terminal", this.decoders.terminal.end());
	}

	/** 在结算时定位保留日志中的关键错误，回传可用于 writeStdin 的 UTF-8 字节游标 */
	public failureExcerpt(): string | undefined {
		const texts: string[] = [];
		let stderr: number = -1;
		let length: number = 0;
		for (const chunk of this.entries) {
			if (chunk !== undefined) {
				if (chunk.channel === "stderr") {
					stderr = length;
				}

				const text: string = chunk.bytes.toString("utf8");
				texts.push(text);
				length += text.length;
			}
		}

		// 在完整的保留窗口中查找，诊断关键词可能跨越缓冲块或落在第一页之外
		const log: string = texts.join("");
		if (log === "") {
			return undefined;
		}

		const match: number = diagnosticIndex(log);
		const index: number = match >= 0 ? match : stderr >= 0 ? stderr : Math.max(0, length - 320);
		let offset: number = Math.max(log.lastIndexOf("\n", index - 1) + 1, index - 64, 0);
		if (offset > 0 && log.charCodeAt(offset) >= 0xdc00 && log.charCodeAt(offset) <= 0xdfff) {
			offset--;
		}

		const cursor: number = this.startCursor + Buffer.byteLength(log.slice(0, offset));
		const excerpt: string = Array.from(log.slice(offset, offset + 768)).slice(0, 384).join("");
		return `日志摘录（cursor=${String(cursor)}）：${excerpt}`;
	}

	/**
	 * 从指定位置返回有限的完整 UTF-8 字符及后续游标
	 * @param cursor 上一次页的后续位置，缺省从日志起点请求
	 */
	public read(cursor: number = 0): IExecutionOutputPage {
		const oldest: number = this.startCursor;
		const endCursor: number = this.endCursor;
		let nextCursor: number = Math.min(Math.max(cursor, oldest), endCursor);
		let startCursor: number = nextCursor;
		let position: number = oldest;
		let remaining: number = MAX_PAGE_BYTES;
		const chunks: IExecutionOutputChunk[] = [];
		for (let index = this.head; index < this.entries.length && remaining > 0; index += 1) {
			const entry: IBufferedChunk | undefined = this.entries[index];
			if (entry === undefined) {
				continue;
			}

			const entryEnd: number = position + entry.bytes.length;
			if (entryEnd <= nextCursor) {
				position = entryEnd;
				continue;
			}

			const offset: number = boundaryAfter(entry.bytes, nextCursor - position);
			nextCursor = position + offset;
			if (chunks.length === 0) {
				startCursor = nextCursor;
			}

			const limit: number = boundaryBefore(entry.bytes, Math.min(entry.bytes.length, offset + remaining));
			if (limit === offset && offset !== entry.bytes.length) {
				break;
			}

			if (limit > offset) {
				const previous: IExecutionOutputChunk | undefined = chunks.at(-1);
				const text: string = entry.bytes.toString("utf8", offset, limit);
				if (previous?.channel === entry.channel) {
					chunks[chunks.length - 1] = { channel: entry.channel, text: previous.text + text };
				} else if (chunks.length < MAX_PAGE_CHUNKS) {
					chunks.push({ channel: entry.channel, text });
				} else {
					break;
				}

				nextCursor = position + limit;
				remaining -= limit - offset;
			}

			if (limit < entry.bytes.length) {
				break;
			}

			position = entryEnd;
		}

		return { startCursor, endCursor, nextCursor, expired: cursor < oldest, truncated: nextCursor < endCursor, chunks };
	}

	/**
	 * 保存安全文本的后缀，推进未保留部分的游标
	 * @param channel 已解码文本的通道
	 * @param text 完成过滤的文本
	 */
	private appendText(channel: TOutputChannel, text: string): void {
		if (text.length === 0) {
			return;
		}

		const bytes: Buffer = Buffer.from(text);
		this.writtenBytes += bytes.length;
		let offset: number = boundaryAfter(bytes, Math.max(0, bytes.length - MAX_LOG_BYTES));
		if (offset > 0) {
			// 当前数据本身已越过整个日志窗口，旧数据不能跨过被丢弃的间隔
			this.entries = [];
			this.head = 0;
			this.retainedBytes = 0;
		}

		while (offset < bytes.length) {
			const end: number = boundaryBefore(bytes, Math.min(bytes.length, offset + LOG_CHUNK_BYTES));
			this.entries.push({ channel, bytes: Buffer.from(bytes.subarray(offset, end)) });
			this.retainedBytes += end - offset;
			offset = end;
		}

		this.trim();
	}

	/** 清除超出保留窗口的前缀，确保新窗口从完整字符开始 */
	private trim(): void {
		while (this.retainedBytes > MAX_LOG_BYTES || this.entries.length - this.head > MAX_LOG_CHUNKS) {
			const first: IBufferedChunk | undefined = this.entries[this.head];
			if (first === undefined) {
				break;
			}

			const overflow: number = this.entries.length - this.head > MAX_LOG_CHUNKS
				? first.bytes.length
				: this.retainedBytes - MAX_LOG_BYTES;
			const offset: number = boundaryAfter(first.bytes, Math.min(overflow, first.bytes.length));
			this.retainedBytes -= offset;
			if (offset < first.bytes.length) {
				this.entries[this.head] = { channel: first.channel, bytes: Buffer.from(first.bytes.subarray(offset)) };
				break;
			}

			this.entries[this.head] = undefined;
			this.head += 1;
		}

		if (this.head >= 1024 && this.head * 2 >= this.entries.length) {
			this.entries = this.entries.slice(this.head);
			this.head = 0;
		}
	}
}
