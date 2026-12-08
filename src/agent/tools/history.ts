import { tool, type ToolSet } from "ai";
import { z } from "zod";

import type { HistoryTurn, IHistoryEntry, IHistoryItem } from "../context/sessionHistory.js";

interface ISearchInput {
	/** 精确匹配原文的子串 */
	query?: string | undefined;
	/** 限制命中的消息角色 */
	role?: "user" | "assistant" | "tool" | undefined;
	/** 限制命中的工具名称 */
	toolName?: string | undefined;
	/** 上一页末尾的记录编号 */
	cursor?: string | undefined;
	/** 每页最多返回的记录数 */
	limit?: number | undefined;
}

interface IReadInput {
	/** 搜索或上下文预览给出的条目 ID */
	id: string;
	/** 从零开始的 Unicode 码点位置 */
	offset?: number | undefined;
	/** 当前页最多包含的码点数 */
	limit?: number | undefined;
}

const searchSchema: z.ZodType<ISearchInput> = z.object({
	query: z.string().optional().describe("区分大小写的原文字串，省略时按最近顺序列出记录"),
	role: z.enum(["user", "assistant", "tool"]).optional().describe("可选的记录角色"),
	toolName: z.string().optional().describe("可选的业务工具全名"),
	cursor: z.string().optional().describe("上一页返回的 nextCursor，使用相同筛选条件继续"),
	limit: z.number().int().min(1).max(20).optional().describe("最多返回的记录数，默认 8"),
});

const readSchema: z.ZodType<IReadInput> = z.object({
	id: z.string().min(1).describe("searchHistory 返回的记录 ID 或模型上下文预览标注的记录 ID"),
	offset: z.number().int().nonnegative().optional().describe("从 0 开始的 Unicode 码点偏移，默认 0"),
	limit: z.number().int().positive().optional().describe("读取的 Unicode 码点数，默认 4000，最多 16000"),
});
type THistoryMetadata = Omit<IHistoryItem, "text">;

interface IHistoryMatch extends THistoryMetadata {
	/** 从命中位置开始的限长原文 */
	preview: string;
	/** 可直接交给读取工具的匹配起点，以 Unicode 码点计数 */
	offset: number;
}

interface ISearchPage {
	/** 按逆序排列的已保存记录 */
	items: IHistoryMatch[];
	/** 存在更多匹配结果时用于继续查询的游标 */
	nextCursor?: string;
}

interface IReadPage extends THistoryMetadata {
	/** 本页保留的原文片段 */
	text: string;
	/** 本页第一个 Unicode 码点在条目中的位置 */
	offset: number;
	/** 还有内容时下一页的起始码点位置 */
	nextOffset?: number;
}

/** 匹配包含代理对的文本，普通 BMP 文本可直接使用字符串偏移 */
const surrogatePair: RegExp = /[\u{10000}-\u{10FFFF}]/u;

/**
 * 从最新一条消息开始遍历可读分段，查的是会话档案，不是模型收到的消息列表
 * @param entries 包含已提交和暂存消息的档案，包含被摘要覆盖的记录
 */
function* recentItems(entries: readonly IHistoryEntry[]): Generator<IHistoryItem> {
	for (let index: number = entries.length - 1; index >= 0; index--) {
		const items: readonly IHistoryItem[] = entries[index]?.items ?? [];
		for (let part: number = items.length - 1; part >= 0; part--) {
			const item: IHistoryItem | undefined = items[part];
			if (item !== undefined) {
				yield item;
			}
		}
	}
}

/**
 * 返回给定码点范围及准确的续读偏移
 * @param item 已捕获的原始分段
 * @param offset 从零起算的码点位置
 * @param limit 当前窗口允许返回的码点个数
 */
function pageOf(item: IHistoryItem, offset: number, limit: number): IReadPage {
	const { text, ...metadata }: IHistoryItem = item;
	let start: number = Math.min(offset, text.length);
	let end: number = Math.min(start + limit, text.length);
	let position: number = start;
	if (surrogatePair.test(text)) {
		start = 0;
		end = 0;
		position = 0;
		for (const point of text) {
			if (position >= offset + limit) {
				break;
			}

			if (position < offset) {
				start += point.length;
			}

			end += point.length;
			position++;
		}

		position = Math.min(offset, position);
	}

	return {
		...metadata, text: text.slice(start, end), offset: position,
		...(end < text.length ? { nextOffset: position + limit } : {}),
	};
}

/**
 * 检查可检索记录的过滤条件并计算匹配的码点位置
 * @param item 当前候选分段
 * @param input 模型指定的查询条件
 */
function matchOffset(item: IHistoryItem, input: ISearchInput): number {
	if (
		item.toolName === "searchHistory" || item.toolName === "readHistoryItem" ||
		(input.role !== undefined && item.role !== input.role) ||
		(input.toolName !== undefined && item.toolName !== input.toolName)
	) {
		return -1;
	}

	const index: number = item.text.indexOf(input.query ?? "");
	if (index <= 0) {
		return index;
	}

	const prefix: string = item.text.slice(0, index);
	return surrogatePair.test(prefix) ? Array.from(prefix).length : index;
}

/**
 * 先用原文筛出匹配条目，只返回短预览、记录 ID 和命中位置
 * 跳过历史工具自己生成的副本，避免把同一段原文重复列为来源
 * @param turn 提供稳定消息顺序的当前轮次
 * @param input 文本、角色、工具及游标条件
 * @param budget 所有预览合计可返回的最大码点数
 */
export function searchHistory(turn: HistoryTurn, input: ISearchInput, budget: number = 4000): ISearchPage {
	const items: IHistoryMatch[] = [];
	const limit: number = Math.min(input.limit ?? 8, Math.max(1, Math.floor(budget / 100)));
	const previewLimit: number = Math.max(1, Math.min(160, Math.floor(budget / limit)));
	let pastCursor: boolean = input.cursor === undefined;
	let lastId: string = "";
	for (const item of recentItems(turn.entries)) {
		// 稳定条目 ID 作为排他游标，查询期间新增记录也不会让后续页重复
		if (!pastCursor) {
			pastCursor = item.id === input.cursor;
			continue;
		}

		const offset: number = matchOffset(item, input);
		if (offset < 0) {
			continue;
		}

		if (items.length === limit) {
			return { items, nextCursor: lastId };
		}

		const page: IReadPage = pageOf(item, offset, previewLimit);
		const { text: preview, ...metadata }: IReadPage = page;
		items.push({ ...metadata, preview });
		lastId = item.id;
	}

	if (!pastCursor) {
		throw new Error("会话历史游标无效。");
	}

	return { items };
}

/**
 * 用摘要、工具预览或搜索结果里的 ID 找回档案中的原文，再按预算返回一页
 * @param turn 包含当前可读取消息的轮次
 * @param input 记录 ID 与请求的码点区间
 * @param budget 当前上下文允许的最大返回长度，单位为码点
 */
export function readHistoryItem(turn: HistoryTurn, input: IReadInput, budget: number = 16000): IReadPage {
	const limit: number = Math.max(1, Math.min(input.limit ?? 4000, 16000, budget));
	for (const item of recentItems(turn.entries)) {
		if (item.id === input.id) {
			return pageOf(item, input.offset ?? 0, limit);
		}
	}

	throw new Error("当前会话中找不到此记录 ID。");
}

/**
 * 把回查工具绑定到本轮档案，让 SDK 可以执行模型发出的工具调用
 * 回查结果和其他工具结果一样，在下一步跟随消息一起交给模型
 * @param turn 绑定到工具生命周期的当前轮次
 * @param pageLimit 执行回查时取得当前步骤的返回长度上限
 */
export function createHistoryTools(turn: HistoryTurn, pageLimit?: () => number): ToolSet {
	/**
	 * 查找记录并返回带命中位置的短预览
	 * @param input 模型提供的查询条件
	 */
	function search(input: ISearchInput): Promise<ISearchPage> {
		return Promise.resolve(searchHistory(turn, input, pageLimit?.()));
	}

	/**
	 * 使用剩余窗口预算读取一页原文
	 * @param input 记录 ID 及码点范围
	 */
	function read(input: IReadInput): Promise<IReadPage> {
		return Promise.resolve(readHistoryItem(turn, input, pageLimit?.()));
	}

	return {
		searchHistory: tool({
			description: "按关键词、角色或工具名查找本次会话的原始记录，返回记录 ID 和命中位置",
			inputSchema: searchSchema, execute: search,
		}),
		readHistoryItem: tool({
			description: "按记录 ID 和字符偏移读取原始记录，可用 nextOffset 继续翻页",
			inputSchema: readSchema, execute: read,
		}),
	};
}
