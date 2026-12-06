import type { AssistantContent, ModelMessage, ToolCallPart, ToolContent, ToolResultPart } from "ai";

/** 单条工具输出可长期保存在本次会话中的 UTF-8 字节预算 */
const MAX_OUTPUT_BYTES: number = 1024 * 1024;

interface ICapturedText {
	/** 保留的工具输出前缀 */
	readonly text: string;
	/** 输入是否超过捕获上限 */
	readonly truncated: boolean;
}

/**
 * 将会话内保存的工具文本限制在 1 MiB 的完整 UTF-8 字符以内
 * @param text 工具输出的文本表示
 */
export function captureToolText(text: string): ICapturedText {
	if (Buffer.byteLength(text, "utf8") <= MAX_OUTPUT_BYTES) {
		return { text, truncated: false };
	}

	// Buffer.write 避免切开多字节字符，并让截断后的字符串释放原始大输出
	const prefix: Buffer = Buffer.allocUnsafe(MAX_OUTPUT_BYTES);
	const bytes: number = prefix.write(text);
	return { text: prefix.toString("utf8", 0, bytes), truncated: true };
}

export interface IHistoryCheckpoint {
	/** 供后续模型请求使用的旧记录摘要 */
	readonly summary: string;
	/** 已纳入摘要的原始消息前缀长度 */
	readonly through: number;
}

export interface IHistoryItem {
	/** 可跨多次压缩使用的记录 ID */
	readonly id: string;
	/** 记录所属的用户轮次，从 1 开始 */
	readonly turn: number;
	/** 区分用户输入、助手输出与工具结果 */
	readonly role: ModelMessage["role"];
	/** 保留的原文或紧凑 JSON 表示 */
	readonly text: string;
	/** 工具调用或结果对应的注册名 */
	readonly toolName?: string;
	/** SDK 分配给同一调用及其结果的标识 */
	readonly toolCallId?: string;
	/** 工具返回成功结果或执行错误的状态 */
	readonly status?: "success" | "error";
	/** 采集时是否因达到单条输出上限而丢弃了末尾 */
	readonly truncated: boolean;
}

export interface IHistoryEntry {
	/** 原始消息编号，第一条可读分段沿用该编号 */
	readonly id: string;
	/** 记录所属的用户轮次 */
	readonly turn: number;
	/** 保留调用及其结果关系的 SDK 消息 */
	readonly message: ModelMessage;
	/** 可按稳定编号分别读取的正文、调用和结果 */
	readonly items: readonly IHistoryItem[];
}

/**
 * 将 SDK 消息与独立可查的分段一起写入本轮档案
 * @param id 本条消息的稳定 ID
 * @param turn 本条消息所属的用户轮次
 * @param message SDK 生成的原始消息
 */
function captureEntry(id: string, turn: number, message: ModelMessage): IHistoryEntry {
	const items: IHistoryItem[] = [];

	/** 为下一条可读分段生成可由工具返回给模型的稳定 ID */
	function nextId(): string {
		return items.length === 0 ? id : `${id}.${String(items.length + 1)}`;
	}

	/**
	 * 保留用户或助手的公开正文
	 * @param text 原始文本
	 */
	function captureText(text: string): void {
		items.push({ id: nextId(), turn, role: message.role, text, truncated: false });
	}

	/**
	 * 记录工具参数，维持与结果相同的 SDK 调用 ID
	 * @param part 助手生成的工具调用分段
	 */
	function captureCall(part: ToolCallPart): void {
		items.push({
			id: nextId(), turn, role: "assistant", text: part.input === undefined ? "" : JSON.stringify(part.input),
			toolName: part.toolName, toolCallId: part.toolCallId, truncated: false,
		});
	}

	/**
	 * 限制单条工具输出的捕获字节数，保留完整 UTF-8 字符
	 * @param part 携带 SDK 调用 ID 与原始结果的分段
	 */
	function captureResult(part: ToolResultPart): ToolResultPart {
		const itemId: string = nextId();
		const output: ToolResultPart["output"] = part.output;
		const source: string = typeof output.value === "string" ? output.value : JSON.stringify(output.value);
		const { text, truncated }: ICapturedText = captureToolText(source);
		const status: "error" | "success" = output.type === "error-text" || output.type === "error-json"
			? "error" : "success";
		items.push({
			id: itemId, turn, role: "tool", toolName: part.toolName, toolCallId: part.toolCallId, status, text, truncated,
		});
		if (!truncated) {
			return part;
		}

		const type: "error-text" | "text" = status === "error" ? "error-text" : "text";
		return { ...part, output: { type, value: `${text}\n[会话采集已截断，记录 ${itemId}]` } };
	}

	let stored: ModelMessage = message;
	if (typeof message.content === "string") {
		if (message.role !== "system") {
			captureText(message.content);
		}
	} else if (message.role === "tool") {
		const content: ToolContent = message.content.map(captureResult);
		stored = { ...message, content };
	} else if (message.role === "assistant") {
		const content: Exclude<AssistantContent, string> = [];
		for (const part of message.content) {
			if (part.type === "tool-result") {
				content.push(captureResult(part));
			} else {
				content.push(part);
				if (part.type === "tool-call") {
					captureCall(part);
				} else if (part.type === "text") {
					captureText(part.text);
				}
			}
		}

		stored = { ...message, content };
	} else {
		for (const part of message.content) {
			if (part.type === "text") {
				captureText(part.text);
			}
		}
	}

	return { id, turn, message: stored, items };
}

interface ISessionSnapshot {
	/** 最近成功轮次提交的不可变消息序列 */
	readonly entries: readonly IHistoryEntry[];
	/** 已提交的最近轮次编号 */
	readonly turn: number;
	/** 与消息序列同时提交的摘要位置 */
	readonly checkpoint: IHistoryCheckpoint;
}

export class HistoryTurn {
	private readonly records: IHistoryEntry[];
	private readonly start: number;
	private turnNumber: number;
	private closed: boolean = false;

	/**
	 * 在已提交快照上暂存新轮次
	 * @param base 用于此次提交的会话起始快照
	 * @param serial 本事务独有的编号，失败重试也不会复用
	 * @param publish 完成本轮后发布消息和摘要
	 */
	public constructor(
		private readonly base: ISessionSnapshot,
		private readonly serial: number,
		private readonly publish: (snapshot: ISessionSnapshot) => void,
	) {
		this.records = [...base.entries];
		this.start = this.records.length;
		this.turnNumber = base.turn + 1;
	}

	/** 读取原始顺序的已提交消息及本轮暂存消息 */
	public get entries(): readonly IHistoryEntry[] {
		return this.records;
	}

	/** 读取最近的用户轮次编号 */
	public get currentTurn(): number {
		return this.turnNumber;
	}

	/** 读取开始本轮时使用的摘要和覆盖位置 */
	public get checkpoint(): IHistoryCheckpoint {
		return this.base.checkpoint;
	}

	/**
	 * 按 SDK 顺序暂存新增消息，使后续工具步骤可立即读取
	 * @param messages 尚未纳入档案的用户或模型步骤消息
	 */
	public stage(messages: readonly ModelMessage[]): void {
		if (this.closed) {
			throw new Error("会话轮次已经提交。");
		}

		for (const message of messages) {
			// 兼容调用者一次传入包含若干用户轮次的旧消息数组
			if (message.role === "user" && this.records.length > this.start) {
				this.turnNumber++;
			}

			const sequence: number = this.records.length - this.start + 1;
			const id: string = `h${String(this.serial)}-${String(sequence)}`;
			this.records.push(captureEntry(id, this.turnNumber, message));
		}
	}

	/**
	 * 一次发布完整轮次和对应摘要
	 * @param checkpoint 成功使用的摘要及原始记录覆盖位置
	 */
	public commit(checkpoint: IHistoryCheckpoint): void {
		if (this.closed) {
			throw new Error("会话轮次已经提交。");
		}

		this.publish({ entries: this.records, turn: this.turnNumber, checkpoint });
		this.closed = true;
	}
}

export class SessionHistory {
	private snapshot: ISessionSnapshot = { entries: [], turn: 0, checkpoint: { summary: "", through: 0 } };
	private serial: number = 0;

	/**
	 * 创建独立的轮次，失败或取消时可直接放弃
	 * @param input 当前用户原文或已有调用者提供的结构化消息序列
	 */
	public begin(input: string | readonly ModelMessage[]): HistoryTurn {
		const base: ISessionSnapshot = this.snapshot;
		/**
		 * 原子发布新快照，防止较慢的并发轮次覆盖已提交的数据
		 * @param snapshot 要保存的消息与摘要
		 */
		const publish: (snapshot: ISessionSnapshot) => void = (snapshot): void => {
			if (this.snapshot !== base) {
				throw new Error("会话历史已更新，请重新发起本轮请求。");
			}

			this.snapshot = snapshot;
		};

		const turn: HistoryTurn = new HistoryTurn(base, ++this.serial, publish);
		turn.stage(typeof input === "string" ? [{ role: "user", content: input }] : input);
		return turn;
	}
}
