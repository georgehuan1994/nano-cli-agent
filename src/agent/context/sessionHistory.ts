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

/** 标记旧消息在模型输入中可以用哪份摘要代替，不会删除档案里的消息 */
export interface IHistoryCheckpoint {
	/** 用来代表这段历史的滚动摘要，尚未压缩时为空 */
	readonly summary: string;
	/** 已覆盖的消息条数，也是第一条未覆盖消息在 entries 中的下标，0 表示尚未覆盖 */
	readonly through: number;
}

/** 一条消息中可单独搜索或分页读取的部分，例如一段正文或一次工具结果 */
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

/** 一条会话消息的档案，既有发给模型用的结构，也有摘要和回查用的可读分段 */
export interface IHistoryEntry {
	/** 原始消息编号，第一条可读分段沿用该编号 */
	readonly id: string;
	/** 记录所属的用户轮次 */
	readonly turn: number;
	/** 保留角色和工具调用配对关系的 SDK 消息，单条工具输出受采集上限约束 */
	readonly message: ModelMessage;
	/** 按稳定编号读取的正文、调用和结果，一条消息可能包含多个分段 */
	readonly items: readonly IHistoryItem[];
}

/** 一次成功提交的消息增量和累计摘要位置 */
export interface IHistoryCommit {
	/** 为该组消息分配档案 ID 时使用的事务编号 */
	readonly serial: number;
	/** 这组消息结束后的用户轮次编号 */
	readonly turn: number;
	/** 本次新增的完整消息组和各部分的稳定 ID */
	readonly entries: readonly IHistoryEntry[];
	/** 从整个历史起点计算的摘要位置 */
	readonly checkpoint: IHistoryCheckpoint;
}

type TStepMessage = Extract<ModelMessage, { role: "assistant" | "tool" }>;

/**
 * 运行和回放共用同一条约束，模型步骤不能另开用户轮次或写入系统提示
 * @param message SDK 消息或日志中的已归档消息
 */
function isStepMessage(message: ModelMessage): message is TStepMessage {
	return message.role === "assistant" || message.role === "tool";
}

/**
 * 将一条模型步骤消息整理成会话档案，保留消息结构并为可读部分分配 ID
 * @param id 本条消息的稳定 ID
 * @param turn 本条消息所属的用户轮次
 * @param message SDK 生成的原始消息
 */
function captureEntry(id: string, turn: number, message: TStepMessage): IHistoryEntry {
	const items: IHistoryItem[] = [];

	/** 为下一条可读分段生成可由工具返回给模型的稳定 ID */
	function nextId(): string {
		return items.length === 0 ? id : `${id}.${String(items.length + 1)}`;
	}

	/**
	 * 保留助手的公开正文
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
		captureText(message.content);
	} else if (message.role === "tool") {
		const content: ToolContent = message.content.map(captureResult);
		stored = { ...message, content };
	} else {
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

/** 本轮的暂存区，下一步可以读到新增消息，但只有 commit 才会更新会话 */
export class HistoryTurn {
	/** 本轮唯一的用户输入，压缩历史后仍按原文发送 */
	public readonly request: IHistoryEntry;
	private readonly records: IHistoryEntry[];
	private readonly start: number;
	private closed: boolean = false;

	/**
	 * 在已提交快照上暂存新轮次
	 * @param base 用于此次提交的会话起始快照
	 * @param serial 本事务独有的编号，失败重试也不会复用
	 * @param input 当前轮次的用户输入
	 * @param publish 完成本轮后发布消息和摘要
	 */
	public constructor(
		private readonly base: ISessionSnapshot,
		private readonly serial: number,
		input: string,
		private readonly publish: (snapshot: ISessionSnapshot) => void,
	) {
		// 只有 begin 才能创建用户请求，后续模型步骤沿用同一轮次
		const id: string = `h${String(serial)}-1`;
		const turn: number = base.turn + 1;
		this.request = {
			id, turn, message: { role: "user", content: input },
			items: [{ id, turn, role: "user", text: input, truncated: false }],
		};
		this.start = base.entries.length;
		this.records = [...base.entries, this.request];
	}

	/** 读取原始顺序的已提交消息及本轮暂存消息 */
	public get entries(): readonly IHistoryEntry[] {
		return this.records;
	}

	/** 读取最近的用户轮次编号 */
	public get currentTurn(): number {
		return this.request.turn;
	}

	/** 读取上一轮提交的摘要和覆盖位置，供 ContextWindow 从这里继续压缩 */
	public get checkpoint(): IHistoryCheckpoint {
		return this.base.checkpoint;
	}

	/**
	 * 按 SDK 顺序暂存新增消息，让下一步既能沿用调用与结果，也能按 ID 回查它们
	 * @param messages 尚未纳入档案的模型回复与工具结果
	 */
	public stage(messages: readonly ModelMessage[]): void {
		if (this.closed) {
			throw new Error("会话轮次已经提交。");
		}

		// 整批校验后再追加，避免无效消息之前的部分内容进入档案
		if (!messages.every(isStepMessage)) {
			throw new Error("模型步骤只能追加助手消息和工具结果。");
		}

		for (const message of messages) {
			const sequence: number = this.records.length - this.start + 1;
			const id: string = `h${String(this.serial)}-${String(sequence)}`;
			this.records.push(captureEntry(id, this.currentTurn, message));
		}
	}

	/**
	 * 把本轮消息和对应的摘要位置一起写回，避免下一轮读到不同步的数据
	 * @param checkpoint 成功使用的摘要及原始记录覆盖位置
	 * @param beforePublish 发布内存快照前持久化本轮消息的可选回调
	 */
	public commit(checkpoint: IHistoryCheckpoint, beforePublish?: (record: IHistoryCommit) => void): void {
		if (this.closed) {
			throw new Error("会话轮次已经提交。");
		}

		beforePublish?.({
			serial: this.serial, turn: this.currentTurn, entries: this.records.slice(this.start), checkpoint,
		});
		this.publish({ entries: this.records, turn: this.currentTurn, checkpoint });
		this.closed = true;
	}
}

/** 持有最近成功提交的会话快照，下一轮从这个快照开始 */
export class SessionHistory {
	private snapshot: ISessionSnapshot = { entries: [], turn: 0, checkpoint: { summary: "", through: 0 } };
	private serial: number = 0;

	/** 读取当前已提交快照，不开启新轮次或分配事务编号 */
	public get committed(): ISessionSnapshot {
		return this.snapshot;
	}

	/**
	 * 恢复一条已经持久化的完整消息组，保留已分配的记录 ID 与摘要边界
	 * @param record 顺序读取的成功轮次增量
	 */
	public restore(record: IHistoryCommit): void {
		const count: number = this.snapshot.entries.length + record.entries.length;
		if (record.serial <= this.serial || record.turn !== this.snapshot.turn + 1 || record.entries.length === 0 ||
			record.checkpoint.through < 0 || record.checkpoint.through > count) {
			throw new Error("会话模型历史或摘要边界无效。");
		}

		for (const [index, entry] of record.entries.entries()) {
			const { message }: IHistoryEntry = entry;
			const valid: boolean = index === 0 ? message.role === "user" && typeof message.content === "string"
				: isStepMessage(message);
			if (!valid || entry.turn !== record.turn) {
				throw new Error("会话模型历史与提交轮次不符。");
			}
		}

		this.serial = record.serial;
		this.snapshot = {
			entries: [...this.snapshot.entries, ...record.entries], turn: record.turn, checkpoint: record.checkpoint,
		};
	}

	/**
	 * 从已提交的会话开始新一轮，并先存入用户输入
	 * 后续步骤可立即看到输入，失败或取消时放弃本轮即可，旧快照不受影响
	 * @param input 当前用户输入
	 */
	public begin(input: string): HistoryTurn {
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

		return new HistoryTurn(base, ++this.serial, input, publish);
	}
}
