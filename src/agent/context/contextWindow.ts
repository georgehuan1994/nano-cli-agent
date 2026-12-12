import {
	asSchema,
	generateText,
	type LanguageModel,
	type LanguageModelUsage,
	type ModelMessage,
	type ToolResultPart,
	type ToolSet,
} from "ai";
import type { GptEncoding } from "gpt-tokenizer/GptEncoding";
import { DEFAULT_ENCODING, type EncodingName, modelToEncodingMap } from "gpt-tokenizer/mapping";

import type { IOpenAIConfig } from "../../types.js";
import { diagnosticIndex } from "../execution/output.js";
import type { ModelRequests } from "../modelRequests.js";
import { deepSeekReasoningOrigin, filterCompatibleMessages, portableModelMessage } from "../system/filterMessages.js";
import { INTERACTIVE_SYSTEM_PROMPT, SUMMARY_SYSTEM_PROMPT } from "../system/prompt.js";
import type { HistoryTurn, IHistoryCheckpoint, IHistoryEntry, IHistoryItem } from "./sessionHistory.js";

const TEXT_OPTIONS: { disallowedSpecial: Set<string> } = { disallowedSpecial: new Set() };
const LARGE_TOOL_TEXT: number = 32_000;
/** 同一批次的工具反馈按条均分 UTF-8 字节预算，保留调用配对的协议开销另计 */
const TOOL_BATCH_BYTES: number = 32 * 1024;
/** 命令以短反馈为主，完整日志按游标续读 */
const JOB_PAGE_BYTES: number = 8 * 1024;
const projectedTools: WeakMap<IHistoryEntry, IHistoryEntry> = new WeakMap();
const archivedTools: WeakMap<IHistoryEntry, IHistoryEntry> = new WeakMap();
const portableEntries: WeakMap<IHistoryEntry, IHistoryEntry> = new WeakMap();

interface ILookupPosition {
	/** 匹配到首条错误在原始文本中的 UTF-16 下标，未命中为负数 */
	readonly match: number;
	/** 适用于历史工具的 Unicode 码点偏移及采集状态 */
	readonly reference: string;
}

const lookupPositions: WeakMap<IHistoryItem, ILookupPosition> = new WeakMap();

interface IEncodingModule {
	/** 库中所选编码预先绑定的方法与词表 */
	readonly default: GptEncoding;
}

/** 可直接向用户展示的预算或摘要错误 */
export class ContextWindowError extends Error {}

/**
 * 获取网关模型的本地编码器，仅加载所选编码的词表
 * @param name 网关配置的模型名或别名
 */
async function loadEncoding(name: string): Promise<GptEncoding> {
	const encodings: Readonly<Record<string, EncodingName>> = modelToEncodingMap;
	const encoding: EncodingName = Object.hasOwn(encodings, name)
		? encodings[name] ?? DEFAULT_ENCODING : DEFAULT_ENCODING;
	const module: IEncodingModule = await import(`gpt-tokenizer/encoding/${encoding}`) as IEncodingModule;
	return module.default;
}

/**
 * 取得模型可见的函数声明，排除执行函数和凭据
 * @param tools 当前步骤注册的工具
 */
function describeTools(tools: ToolSet): string {
	const definitions: object[] = [];
	for (const [name, fn] of Object.entries(tools)) {
		definitions.push({
			type: "function",
			function: { name, description: fn.description, parameters: asSchema(fn.inputSchema).jsonSchema },
		});
	}

	return JSON.stringify(definitions);
}

/**
 * 估算一条序列化消息和协议字段的 token 数
 * @param message 发送给模型的消息
 * @param encoding 当前模型的本地编码器
 */
function messageWeight(message: ModelMessage, encoding: GptEncoding): number {
	return encoding.countTokens(JSON.stringify(message), TEXT_OPTIONS) + 4;
}

/**
 * 估算每一步都会发送的系统提示和工具声明
 * @param systemPrompt 当前轮次固定的系统提示
 * @param tools 发送给模型的工具声明
 * @param encoding 当前模型的本地编码器
 */
function fixedWeight(systemPrompt: string, tools: ToolSet, encoding: GptEncoding): number {
	return messageWeight({ role: "system", content: systemPrompt }, encoding)
		+ encoding.countTokens(describeTools(tools), TEXT_OPTIONS) + 4;
}

/**
 * 检查不能随历史压缩而移除的输入
 * @param weight 系统提示、工具声明和必选消息的总 token 数
 * @param budget 单次请求允许使用的输入 token 数
 */
function checkPinnedWeight(weight: number, budget: number): void {
	if (weight > budget) {
		throw new ContextWindowError("当前用户输入、系统提示和工具声明已超过输入预算，请缩短输入或检查窗口配置。");
	}
}

/**
 * 在上下文窗口中预留普通请求可消耗的输出空间
 * @param size 当前模型的上下文窗口大小
 * @param maxOutputTokens 普通模型请求的输出 token 上限
 */
function inputBudget(size: number, maxOutputTokens: number | undefined): number {
	return Math.min(Math.floor(size * 0.8), size - (maxOutputTokens ?? 0));
}

/**
 * 提交前预检系统提示、工具声明和包含引用的用户消息，不发送模型请求
 * @param config 本轮模型和上下文窗口设置
 * @param tools 本轮声明的工具
 * @param systemPrompt 本轮固定的系统提示
 * @param input 实际交给模型的用户输入
 */
export async function checkInputFits(
	config: IOpenAIConfig, tools: ToolSet, systemPrompt: string, input: string,
): Promise<void> {
	if (config.contextWindow === undefined) {
		return;
	}

	const encoding: GptEncoding = await loadEncoding(config.modelName);
	const weight: number = fixedWeight(systemPrompt, tools, encoding)
		+ messageWeight({ role: "user", content: input }, encoding);
	checkPinnedWeight(weight, inputBudget(config.contextWindow, config.maxOutputTokens));
}

/**
 * 在同一份归档上复用首次定位的错误，避免每个模型步骤反复扫描大日志
 * @param item 原始档案条目
 */
function lookupPosition(item: IHistoryItem): ILookupPosition {
	const existing: ILookupPosition | undefined = lookupPositions.get(item);
	if (existing !== undefined) {
		return existing;
	}

	// 历史工具按码点分页，避免在超长日志前缀上分配完整的字符数组
	const match: number = diagnosticIndex(item.text);
	let offset: number = 0;
	for (let index: number = 0; index < match; offset++) {
		index += (item.text.codePointAt(index) ?? 0) > 0xffff ? 2 : 1;
	}

	const reference: string = `id=${item.id} offset=${String(offset)}${item.truncated ? "，采集上限后原文不可用" : ""}`;
	const position: ILookupPosition = { match, reference };
	lookupPositions.set(item, position);
	return position;
}

/**
 * 将摘要包装成一条带标记的 assistant 消息，供主模型当作历史资料阅读
 * @param summary 已完成的滚动摘要
 * @param covered 摘要覆盖的历史消息组
 */
function summaryMessage(summary: string, covered: readonly IHistoryEntry[]): ModelMessage {
	const refs: string[] = [];
	// 摘要模型可能遗漏 ID，另带最近几条错误和大型工具结果的回查位置
	for (let index: number = covered.length - 1; index >= 0 && refs.length < 4; index--) {
		for (const item of covered[index]?.items ?? []) {
			if (item.role !== "tool" || item.toolName === "readHistoryItem" || item.toolName === "searchHistory") {
				continue;
			}

			const { match, reference }: ILookupPosition = lookupPosition(item);
			if (item.status === "error" || item.text.length >= LARGE_TOOL_TEXT || match >= 0) {
				refs.push(reference);
				if (refs.length >= 4) {
					break;
				}
			}
		}
	}

	const sources: string = refs.length === 0 ? "" : `\nreadHistoryItem: ${refs.join(", ")}`;
	return { role: "assistant", content: `[历史会话摘要]\n${summary}${sources}` };
}

/**
 * 按 Unicode 码点分段，保证超长单条记录也能分批进入摘要请求
 * @param text 归档记录正文
 * @param size 每段最多包含的码点数
 */
function* splitText(text: string, size: number): Generator<string> {
	let chunk: string = "";
	let length: number = 0;
	for (const point of text) {
		chunk += point;
		if (++length === size) {
			yield chunk;
			chunk = "";
			length = 0;
		}
	}

	if (chunk !== "") {
		yield chunk;
	}
}

/**
 * 截取不割裂 Unicode 码点的预览，并附上原始工具记录 ID
 * @param item 已归档的工具结果
 * @param limit 预览最多包含的码点数
 */
function excerptOf(item: IHistoryItem, limit: number): string {
	const { match, reference }: ILookupPosition = lookupPosition(item);
	const inMiddle: boolean = match >= limit / 3 && match < item.text.length - limit / 3;
	const piece: number = Math.floor(limit / (inMiddle ? 3 : 2));
	const head: string = Array.from(item.text.slice(0, 2 * piece)).slice(0, piece).join("");
	const tail: string = Array.from(item.text.slice(-2 * piece)).slice(-piece).join("");
	const error: string = match < head.length || match >= item.text.length - tail.length ? ""
		: Array.from(item.text.slice(match, match + piece * 2)).slice(0, piece).join("") + " … ";
	return `${head} … ${error}${tail} [readHistoryItem ${reference}]`;
}

/**
 * 缩短回查页时保留来源 ID 和正确的续读位置
 * @param part 历史读取工具的结果
 * @param limit 此次可见的页长
 */
function shortenPage(part: ToolResultPart, limit: number): ToolResultPart {
	const page: ToolResultPart["output"]["value"] = part.output.value;
	if (part.output.type !== "json" || typeof page !== "object" || Array.isArray(page)
		|| typeof page?.["text"] !== "string" || typeof page["offset"] !== "number") {
		return part;
	}

	const points: string[] = Array.from(page["text"]);
	if (points.length <= limit) {
		return part;
	}

	return { ...part, output: {
		type: "json", value: { ...page, text: points.slice(0, limit).join(""), nextOffset: page["offset"] + limit },
	} };
}

/**
 * 将历史搜索压缩为仍能继续翻页的索引，避免反馈指向历史搜索本身
 * @param part 原始搜索结果
 * @param bytes 该条工具结果分得的序列化字节预算
 */
function shortenIndex(part: ToolResultPart, bytes: number): ToolResultPart {
	const page: ToolResultPart["output"]["value"] = part.output.value;
	if (part.output.type !== "json" || !(page instanceof Object) || Array.isArray(page) ||
		!Array.isArray(page["items"])) {
		return part;
	}

	const items: typeof page.items = [...page["items"]];
	while (items.length > 0) {
		const last: typeof items[number] | undefined = items.at(-1);
		if (!(last instanceof Object) || Array.isArray(last) || typeof last["id"] !== "string") {
			break;
		}

		const nextCursor: string | undefined = items.length < page["items"].length ? last["id"]
			: typeof page["nextCursor"] === "string" ? page["nextCursor"] : undefined;
		const output: ToolResultPart["output"] = {
			type: "json", value: { items, ...(nextCursor === undefined ? {} : { nextCursor }) },
		};
		if (Buffer.byteLength(JSON.stringify(output)) <= bytes) {
			return { ...part, output };
		}

		if (items.length === 1) {
			return { ...part, output: { type: "json", value: {
				items: [{ id: last["id"], offset: last["offset"] ?? 0 }],
				...(nextCursor === undefined ? {} : { nextCursor }),
			} } };
		}

		items.pop();
	}

	return part;
}

/**
 * 按作业状态或失败分类给出下一步建议，历史原文保持不变
 * @param status 工具实际返回的业务状态
 * @param code 进程确认的退出码
 */
function actionHint(status: unknown, code: unknown): string | undefined {
	switch (status) {
		case "running":
		case "stopping":
			return "Wait before dependent actions. Use writeStdin with sessionId, cursor=output.nextCursor, " +
				"waitForExit=true.";
		case "exited":
			return code === 0 ? undefined : "Inspect the error and verify the cause before retrying.";
		case "denied":
		case "unavailable":
			return "Do not repeat this operation. Use an available alternative or report the blocker.";
		case "not_found":
		case "invalid_input":
		case "conflict":
			return "Check the target, current state and arguments before retrying.";
		case "timed_out":
		case "spawn_failed":
			return "Check the launch environment and diagnostics before retrying.";
	}

	return undefined;
}

/**
 * 对有结构的作业和文件保留路径、范围、退出状态和分页位置，缩小正文时给出回查入口
 * @param part 工具实际返回的结果
 * @param item 传入档案中的原始工具记录
 * @param actionable 当前轮次的结果才带操作建议，避免旧任务指引新一轮
 * @param limit 需要压缩时最多保留的正文码点数
 */
function feedback(part: ToolResultPart, item: IHistoryItem, actionable: boolean, limit?: number): ToolResultPart {
	const value: ToolResultPart["output"]["value"] = part.output.value;
	if (part.output.type === "json" && value instanceof Object && !Array.isArray(value)) {
		const nextAction: string | undefined = actionable ? actionHint(value["status"], value["exitCode"]) : undefined;
		const hint: Record<string, string> = nextAction === undefined ? {} : { nextAction };
		if (limit === undefined) {
			return nextAction === undefined ? part : { ...part, output: { type: "json", value: { ...value, ...hint } } };
		}

		const output: typeof value[string] | undefined = value["output"];
		if (output instanceof Object && !Array.isArray(output) && Array.isArray(output["chunks"])) {
			const excerpt: string = excerptOf(item, limit);
			return { ...part, output: { type: "json", value: {
				...value, output: { ...output, chunks: [], excerpt }, ...hint,
			} } };
		}

		if (Array.isArray(value["lines"])) {
			const first: typeof value[string] | undefined = value["lines"][0];
			const last: typeof value[string] | undefined = value["lines"].at(-1);
			if (first instanceof Object && !Array.isArray(first) && last instanceof Object && !Array.isArray(last)) {
				return { ...part, output: { type: "json", value: {
					...value, lines: [], startLine: first["line"] ?? 1, endLine: last["line"] ?? 1,
					excerpt: excerptOf(item, limit),
				} } };
			}
		}
	}

	if (limit === undefined) {
		return part;
	}

	const type: "error-text" | "text" = part.output.type.startsWith("error-") ? "error-text" : "text";
	return { ...part, output: { type, value: excerptOf(item, limit) } };
}

/**
 * 主请求和滚动摘要共用每个结果能占的字节数，作业另有更小的上限
 * @param name 产生结果的工具名称
 * @param count 同批结果个数
 */
function outputBudget(name: string | undefined, count: number): number {
	const share: number = Math.floor(TOOL_BATCH_BYTES / count);
	const job: boolean = name === "execCommand" || name === "runCode" ||
		name === "writeStdin" || name === "stopExecution";
	return job ? Math.min(share, JOB_PAGE_BYTES) : share;
}

/**
 * 生成可回查的工具输出预览，同时保留配对所需的工具调用字段
 * @param entry 当前工具消息及其逐项档案
 * @param threshold 需要改用预览的最小文本长度
 * @param limit 预览最多保留的码点数
 * @param actionable 是否为当前轮次的可操作反馈
 */
function previewTools(entry: IHistoryEntry, threshold: number, limit: number, actionable: boolean): ModelMessage {
	const message: ModelMessage = entry.message;
	if (message.role !== "tool") {
		return message;
	}

	/**
	 * 将工具结果缩短为指向原始输出的预览
	 * @param part 需要保留工具调用 ID 的结果
	 */
	function preview(part: ToolResultPart): ToolResultPart {
		/**
		 * 匹配同一个工具调用产生的档案
		 * @param item 当前归档条目
		 */
		function matches(item: IHistoryItem): boolean {
			return item.toolCallId === part.toolCallId;
		}

		const item: IHistoryItem | undefined = entry.items.find(matches);
		if (item === undefined) {
			return part;
		}

		const bytes: number = outputBudget(part.toolName, message.content.length);
		if (item.text.length < threshold && Buffer.byteLength(item.text) <= bytes) {
			const full: ToolResultPart = feedback(part, item, actionable);
			if (Buffer.byteLength(JSON.stringify(full.output)) <= bytes) {
				return full;
			}
		}

		// 已经是原文的一页，缩短后要按实际返回的长度更新下一页位置
		if (part.toolName === "readHistoryItem") {
			return shortenPage(part, Math.max(1, Math.min(limit, Math.floor((bytes - 256) / 6))));
		}

		// 搜索结果已是带原始 ID 的分页索引，不能用指向搜索副本的引用替换
		if (part.toolName === "searchHistory") {
			return shortenIndex(part, bytes);
		}

		// 优先保留结构化字段，异常超长的命令说明或路径退回限长原文
		const points: number = Math.max(12, Math.min(limit, Math.floor((bytes - 160) / 6)));
		const shortened: ToolResultPart = feedback(part, item, actionable, points);
		if (Buffer.byteLength(JSON.stringify(shortened.output)) <= bytes) {
			return shortened;
		}

		const type: "error-text" | "text" = part.output.type.startsWith("error-") ? "error-text" : "text";
		return { ...part, output: { type, value: excerptOf(item, points) } };
	}

	const content: ToolResultPart[] = message.content.map(preview);
	let total: number = 0;
	for (const result of content) {
		total += Buffer.byteLength(JSON.stringify(result.output));
	}

	if (total > TOOL_BATCH_BYTES) {
		throw new ContextWindowError("工具批次过大，无法同时保留所有结果的回查位置，请减少单次调用数量。");
	}

	return { ...message, content };
}

/**
 * 普通请求先用带记录 ID 的预览代替长工具输出，避免为全文估算 token
 * 只调整副本中的 message，档案和摘要、回查所用的 items 不变
 * @param entry 会话内的一条原始消息
 * @param actionable 仅对本轮结果提供下一步建议
 */
function workingEntry(entry: IHistoryEntry, actionable: boolean): IHistoryEntry {
	if (entry.message.role !== "tool") {
		return entry;
	}

	const cache: typeof projectedTools = actionable ? projectedTools : archivedTools;
	let projected: IHistoryEntry | undefined = cache.get(entry);
	if (projected === undefined) {
		projected = { ...entry, message: previewTools(entry, LARGE_TOOL_TEXT, 2_000, actionable) };
		cache.set(entry, projected);
	}

	return projected;
}

/**
 * 旧轮次可能来自不同的网关，归档仍保留其原始协议结构
 * @param entry 本次请求所用的旧轮次消息和工具预览
 * @param reasoningOrigin 当前模型接受的历史 DeepSeek 推理来源
 */
function archivedEntry(entry: IHistoryEntry, reasoningOrigin: string | undefined): IHistoryEntry {
	// DeepSeek 工具请求要求回传同网关和模型生成的推理，其他历史走通用转换
	if (reasoningOrigin !== undefined && entry.message.providerOptions?.["nca"]?.["deepSeekReasoningOrigin"]
		=== reasoningOrigin) {
		return entry;
	}

	let available: IHistoryEntry | undefined = portableEntries.get(entry);
	if (available === undefined) {
		available = { ...entry, message: portableModelMessage(entry.message) };
		portableEntries.set(entry, available);
	}

	return available;
}

/**
 * 取出归档条目对应的模型消息
 * @param entry 会话内的一条消息
 */
function messageOf(entry: IHistoryEntry): ModelMessage {
	return entry.message;
}

/**
 * 根据会话档案为每个模型步骤组装输入，不改动档案本身
 * 新摘要先供本轮后续步骤使用，等整轮成功再由 runAgent 和本轮消息一起提交
 */
export class ContextWindow {
	private readonly config: IOpenAIConfig;
	private readonly tools: ToolSet;
	private readonly model: LanguageModel;
	private readonly turn: HistoryTurn;
	private readonly systemPrompt: string;
	private readonly signal: AbortSignal | undefined;
	private readonly onSummaryUsage: ((usage: LanguageModelUsage) => void) | undefined;
	private readonly requests: ModelRequests | undefined;
	private state: IHistoryCheckpoint;
	private readLimit: number = 16_000;
	private encoding: GptEncoding | undefined;
	private fixedTokens: number = 0;
	private previousPrompt: string | undefined;
	private readonly weights: WeakMap<ModelMessage, number> = new WeakMap();

	/**
	 * 绑定本轮档案和所用模型，从会话上次提交的摘要继续
	 * @param config 模型及窗口设置
	 * @param tools 可见工具集合
	 * @param model 生成普通回答和摘要的模型
	 * @param turn 本轮事务中的完整会话档案
	 * @param abortSignal 用户取消本轮请求时中止摘要
	 * @param onSummaryUsage 获得摘要请求的实际用量后通知调用方
	 * @param systemPrompt 主模型本轮固定的完整系统提示
	 * @param requests 与普通模型共用的实际请求记录
	 */
	public constructor(
		config: IOpenAIConfig, tools: ToolSet, model: LanguageModel, turn: HistoryTurn,
		abortSignal?: AbortSignal, onSummaryUsage?: (usage: LanguageModelUsage) => void,
		systemPrompt: string = INTERACTIVE_SYSTEM_PROMPT, requests?: ModelRequests,
	) {
		this.config = config;
		this.tools = tools;
		this.model = model;
		this.turn = turn;
		this.systemPrompt = systemPrompt;
		this.signal = abortSignal;
		this.onSummaryUsage = onSummaryUsage;
		this.requests = requests;
		this.state = turn.checkpoint;
	}

	/** 取得本轮最新的摘要和覆盖位置，供 runAgent 成功时提交 */
	public get checkpoint(): IHistoryCheckpoint {
		return this.state;
	}

	/** 取得按当前请求剩余预算调整后的每页最大码点数 */
	public get pageLimit(): number {
		return this.readLimit;
	}

	/**
	 * 估算一条结构化消息，避免重复编码仍在当前窗口中的工具输出
	 * @param message 模型可见的消息和工具调用字段
	 * @param encoding 当前模型的本地编码器
	 * @returns 估算的消息权重（码点数）
	 */
	private weight(message: ModelMessage, encoding: GptEncoding): number {
		let weight: number | undefined = this.weights.get(message);
		if (weight === undefined) {
			weight = messageWeight(message, encoding);
			this.weights.set(message, weight);
		}

		return weight;
	}

	/**
	 * 用单独的模型请求生成摘要，不把摘要当作主对话的答复输出
	 * 记录太多时分批发送，下一批在上一批生成的摘要上继续合并
	 * @param entries 本次选中、尚未被旧摘要覆盖的连续档案
	 * @param encoding 当前模型的本地编码器
	 * @param budget 单次摘要请求的输入预算
	 * @param outputLimit 单份摘要最多占用的 token
	 */
	private async summarize(
		entries: readonly IHistoryEntry[], encoding: GptEncoding, budget: number, outputLimit: number,
	): Promise<string> {
		let summary: string = this.state.summary;
		// 摘要请求也有输入上限，先留出提示和已有摘要的空间，其余才用来放新记录
		const overhead: number = encoding.countTokens(SUMMARY_SYSTEM_PROMPT, TEXT_OPTIONS) + 32;
		const recordBudget: number = budget - overhead - Math.max(outputLimit, encoding.countTokens(summary, TEXT_OPTIONS));
		if (recordBudget < 64) {
			throw new ContextWindowError("窗口过小，无法在预算内生成会话摘要。");
		}

		// 每个码点最多占四个 UTF-8 字节，即使遇到陌生字符也能装下一个片段
		const chunkSize: number = Math.max(1, Math.floor((recordBudget - 32) / 4));

		// batch 只装一次请求要发送的片段，下面遍历 entries 时才填进去
		let batch: string[] = [];
		let tokens: number = 0;
		const model: LanguageModel = this.model;
		const signal: AbortSignal | undefined = this.signal;
		const onUsage: typeof this.onSummaryUsage = this.onSummaryUsage;
		const requests: ModelRequests | undefined = this.requests;

		/** 把 "已有摘要" + "当前批次" 发给模型，生成摘要，清空 batch，并把返回的摘要交给下一批接着更新 */
		async function flush(): Promise<void> {
			signal?.throwIfAborted();
			try {
				const result: Awaited<ReturnType<typeof generateText>> = await generateText({
					model, system: SUMMARY_SYSTEM_PROMPT,
					prompt: `Existing summary:\n${summary}\nNew records:\n${batch.join("\n")}`,
					maxOutputTokens: outputLimit, maxRetries: 0,
					...(signal === undefined ? {} : { abortSignal: signal }),
				});
				requests?.complete("summary", result.finishReason, result.usage);
				onUsage?.(result.usage);
				if (result.finishReason !== "stop") {
					throw new ContextWindowError("会话摘要未完整生成，保留原始记录。");
				}

				summary = result.text.trim();
				if (summary === "" || encoding.countTokens(summary, TEXT_OPTIONS) > outputLimit) {
					throw new ContextWindowError("模型返回的会话摘要为空或超出预算。");
				}
			} catch (error) {
				signal?.throwIfAborted();
				if (error instanceof ContextWindowError) {
					throw error;
				}

				throw new ContextWindowError("生成会话摘要失败，请检查网关或重试。", { cause: error });
			}

			batch = [];
			tokens = 0;
		}

		// 把这些记录拆成带 ID 和角色的文本片段，逐条加入 batch，超出预算时先生成摘要再继续
		for (const entry of entries) {
			for (const item of entry.items) {
				const label: string = `[${item.id} ${item.role} ${item.toolName ?? ""} ${item.status ?? ""}]`;
				let text: string = item.text === "" ? "(空)" : item.text;
				if (item.role === "tool") {
					const bytes: number = outputBudget(item.toolName, entry.items.length);
					if (text.length >= LARGE_TOOL_TEXT || Buffer.byteLength(text) > bytes) {
						text = excerptOf(item, Math.min(chunkSize, 2_000, Math.max(12, Math.floor((bytes - 160) / 6))));
					}
				}

				for (const chunk of splitText(text, chunkSize)) {
					const line: string = `${label} ${chunk}`;
					const cost: number = encoding.countTokens(line, TEXT_OPTIONS) + 2;
					if (cost > recordBudget) {
						throw new ContextWindowError("单条记录的标识过长，无法在预算内生成会话摘要。");
					}

					if (tokens + cost > recordBudget) {
						await flush();
					}

					batch.push(line);
					tokens += cost;
				}
			}
		}

		// 送出最后一批；没有新记录时也可以把已有摘要单独压短
		if (batch.length > 0 || summary !== "") {
			await flush();
		}

		return summary;
	}

	/**
	 * 每次主模型请求前组装要发送的消息
	 * 压缩后，用一条以 [历史会话摘要] 开头的 assistant 消息代替旧历史，同时保留近期消息、系统消息和本轮问题
	 * @param systemPrompt 本步骤含作业和预算反馈的系统提示
	 * @returns 下一次 streamText 请求使用的消息列表
	 */
	public async prepare(systemPrompt: string = this.systemPrompt): Promise<ModelMessage[]> {
		this.signal?.throwIfAborted();

		const currentTurn: number = this.turn.currentTurn;
		const reasoningOrigin: string | undefined = deepSeekReasoningOrigin(this.config);
		/**
		 * 保留本轮网关产生的配套信息，旧轮次只投影通用历史
		 * @param entry 当前上下文中的单条消息
		 */
		function projectMessage(entry: IHistoryEntry): IHistoryEntry {
			const working: IHistoryEntry = workingEntry(entry, entry.turn === currentTurn);
			return entry.turn === currentTurn ? working : archivedEntry(working, reasoningOrigin);
		}

		const entries: readonly IHistoryEntry[] = this.turn.entries.map(projectMessage);

		// 未配置窗口时不估算 token，也不生成摘要，但超长工具结果仍只发送预览
		const size: number | undefined = this.config.contextWindow;
		if (size === undefined) {
			return filterCompatibleMessages(entries.map(messageOf));
		}

		// 根规则和工具在轮次内冻结，作业或预算说明更新时重新估算提示成本
		this.encoding ??= await loadEncoding(this.config.modelName);
		if (this.previousPrompt !== systemPrompt) {
			this.fixedTokens = fixedWeight(systemPrompt, this.tools, this.encoding);
			this.previousPrompt = systemPrompt;
		}

		const encoding: GptEncoding = this.encoding;
		// 超过输入预算时尝试压缩，以不超过窗口的 25% 为目标
		const high: number = inputBudget(size, this.config.maxOutputTokens);
		const low: number = Math.min(high, Math.floor(size * 0.25));

		// 找到本轮需要持续保留的用户请求
		const currentUserRequest: IHistoryEntry | undefined = entries.find((e: IHistoryEntry): boolean =>
			e.turn === currentTurn && e.message.role === "user");

		/**
		 * 保留显式 system 指令和本轮原始问题
		 * @param entry 待检查的归档消息
		 */
		function isCurrentRequestOrSystem(entry: IHistoryEntry): boolean {
			return entry === currentUserRequest || entry.message.role === "system";
		}

		let pinnedWeight: number = this.fixedTokens;
		const pinned: IHistoryEntry[] = entries.filter(isCurrentRequestOrSystem);
		for (const entry of pinned) {
			pinnedWeight += this.weight(entry.message, encoding);
		}

		// 必须保留的内容本身就放不下时，压缩其他历史也没有用
		checkPinnedWeight(pinnedWeight, high);

		// through 是从开头已被摘要覆盖的消息条数，suffix 从第一条未覆盖的消息开始
		// 比如 through = 5，表示前 5 条记录进入了摘要覆盖范围，entries.slice(5) 就是还直接发给模型的消息
		let through: number = this.state.through;
		let summary: string = this.state.summary;
		let suffix: readonly IHistoryEntry[] = entries.slice(through);

		/**
		 * 用一条摘要消息代替已覆盖的历史，系统消息和本轮问题如被切掉则原样补回
		 * @param historySummary 本次请求使用的摘要，空字符串表示不插入摘要消息
		 * @param uncoveredEntries 从摘要覆盖位置开始仍直接发送的档案
		 */
		function buildMessages(historySummary: string, uncoveredEntries: readonly IHistoryEntry[]): ModelMessage[] {
			const result: ModelMessage[] = [];
			for (const entry of pinned) {
				if (entry.message.role === "system" && !uncoveredEntries.includes(entry)) {
					result.push(entry.message);
				}
			}

			if (historySummary !== "") {
				result.push(summaryMessage(historySummary, entries.slice(0, through)));
			}

			if (currentUserRequest !== undefined && !uncoveredEntries.includes(currentUserRequest)) {
				result.push(currentUserRequest.message);
			}

			return filterCompatibleMessages([...result, ...uncoveredEntries.map(messageOf)]);
		}

		/**
		 * 统计包含系统提示与工具声明的当前输入
		 * @param messages 准备发送的消息
		 */
		const measure: (messages: readonly ModelMessage[]) => number = (messages): number => {
			let tokens: number = this.fixedTokens;
			for (const message of messages) {
				tokens += this.weight(message, encoding);
			}

			return tokens;
		};

		// 先用已有摘要和它还没覆盖的消息试算一次；首次压缩前没有摘要
		let messages: ModelMessage[] = buildMessages(summary, suffix);
		let total: number = measure(messages);

		// 如果估算 token 数超过输入预算，先给新摘要预留空间，再找第一个能让剩余输入降到目标大小的合法切点：
		// - 旧轮次只能整轮压缩，切点在两轮之间
		// - 本轮次只能在一组工具结果之后、下一条 assistant 消息之前切，避免把工具调用和结果拆开
		// 如果所有合法切点都达不到 25%，就用最后一个合法切点；没有合法切点，through 就不动
		if (total > high) {
			const outputLimit: number = Math.max(1, Math.min(2048, Math.floor(size / 8),
				high - pinnedWeight - 24));
			// 先按摘要的最大长度预留空间，再估算还要用摘要代替多少旧消息
			let remaining: number = pinnedWeight + outputLimit + 16;
			for (const entry of suffix) {
				if (!isCurrentRequestOrSystem(entry)) {
					remaining += this.weight(entry.message, encoding);
				}
			}

			// 旧对话按整轮移出，本轮在工具已返回、下一条助手消息还没开始的地方切
			// 这样留下的工具结果不会失去对应的模型调用
			for (const [offset, entry] of suffix.entries()) {
				const next: IHistoryEntry | undefined = suffix[offset + 1];
				if (next === undefined) {
					break;
				}

				if (!isCurrentRequestOrSystem(entry)) {
					remaining -= this.weight(entry.message, encoding);
				}

				if (entry.turn !== next.turn || (entry.turn === currentTurn
					&& entry.message.role === "tool" && next.message.role === "assistant")) {
					through = this.state.through + offset + 1;
					if (remaining <= low) {
						break;
					}
				}
			}

			if (through > this.state.through || encoding.countTokens(summary, TEXT_OPTIONS) > outputLimit) {
				// 只把两个覆盖位置之间的新记录交给摘要模型；预算收紧时也可以只压短旧摘要
				summary = await this.summarize(entries.slice(this.state.through, through), encoding, high, outputLimit);
			}

			// 压缩前：[旧摘要, 待压缩的旧消息, 保留的近期消息]
			// 压缩后：[新摘要, 保留的近期消息]，必要时补回系统消息和本轮问题
			// 这里重建发给模型的列表，不会删除 entries 中的原始记录
			suffix = entries.slice(through);
			messages = buildMessages(summary, suffix);
			total = measure(messages);
			if (total > high) {
				// 剩余消息还太长时，再缩短本次发送的工具结果，保留回查 ID 和调用配对
				const byMessage: Map<ModelMessage, IHistoryEntry> = new Map();
				for (const entry of suffix) {
					byMessage.set(entry.message, entry);
				}

				for (const [index, original] of messages.entries()) {
					if (total <= high) {
						break;
					}

					const entry: IHistoryEntry | undefined = byMessage.get(original);
					if (entry !== undefined && original.role === "tool") {
						const preview: ModelMessage = previewTools(entry, 256, 96, entry.turn === currentTurn);
						total += this.weight(preview, encoding) - this.weight(original, encoding);
						messages[index] = preview;
					}
				}

				if (total > high) {
					throw new ContextWindowError("当前工具消息和用户输入超过窗口预算，请缩短本轮任务或检查窗口配置。");
				}
			}
		}

		this.signal?.throwIfAborted();
		// 先在本轮记住新的摘要和覆盖位置，后续步骤可以沿用，会话档案仍等整轮成功才提交
		this.state = { summary, through };
		// 用剩余 token 反推历史工具的每页码点上限，为协议字段和最多六个 token 的 JSON 转义留空间
		this.readLimit = Math.max(1, Math.min(16_000, Math.floor((high - total - 96) / 6)));
		return messages;
	}
}
