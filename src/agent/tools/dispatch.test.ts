import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { tool, type ToolModelMessage, type ToolSet, type TypedToolCall } from "ai";
import { z } from "zod";

import type { TToolEvent } from "../runAgent.js";
import { dispatchTools, modelTools } from "./dispatch.js";

type TCall = TypedToolCall<ToolSet>;

/**
 * 模拟 SDK 已解析的声明
 * @param toolName 本轮申请的工具
 * @param toolCallId 关联结果的唯一 ID
 * @param path 参数夹具中的文件名
 */
function call(toolName: string, toolCallId: string, path: string = "A"): TCall {
	return { type: "tool-call", dynamic: true, toolName, toolCallId, input: { path } };
}

/** 验证相邻读确实重叠，读写之间必须等到文件实际变更 */
async function readWriteBarrier(): Promise<void> {
	const root: string = await mkdtemp(join(tmpdir(), "nca-dispatch-"));
	const actions: string[] = [];
	const schema: z.ZodType<{ path: string }> = z.strictObject({ path: z.enum(["A", "B"]) });
	let release: () => void;
	/**
	 * 阻塞第一次查询直到第二次返回，确保调度无需依赖计时
	 * @param resolve 第二个查询交回结果时调用
	 */
	function waitForSecond(resolve: () => void): void {
		release = resolve;
	}

	const second: Promise<void> = new Promise(waitForSecond);
	/**
	 * 模拟读取实际文件，第二项先返回
	 * @param input 指定读取文件 A 或 B
	 */
	async function read(input: z.infer<typeof schema>): Promise<string> {
		actions.push(`start ${input.path}`);
		if (input.path === "A") {
			await second;
		}

		const text: string = await readFile(join(root, input.path), "utf8");
		actions.push(text);
		if (input.path === "B") {
			release();
		}

		return text;
	}

	/** 以真实落盘作为进入后续读的条件 */
	async function write(): Promise<string> {
		await writeFile(join(root, "A"), "new");
		actions.push("write");
		return "applied";
	}

	const tools: ToolSet = {
		readFile: tool({ inputSchema: schema, execute: read }),
		applyPatch: tool({ inputSchema: schema, execute: write }),
	};
	assert.equal(modelTools(tools)["applyPatch"]?.execute, undefined);
	const events: TToolEvent[] = [];
	try {
		await writeFile(join(root, "A"), "old");
		await writeFile(join(root, "B"), "other");
		const result: ToolModelMessage = await dispatchTools([
			call("readFile", "1"), call("readFile", "2", "B"), call("applyPatch", "3"), call("readFile", "4"),
		], tools, [], new AbortController().signal, events.push.bind(events));
		assert.deepEqual(actions, ["start A", "start B", "other", "old", "write", "start A", "new"]);
		assert.equal(events.length, 8);
		const answers: string[] = [];
		for (const item of result.content) {
			assert.equal(item.output.type, "text");
			answers.push(`${item.toolCallId}=${item.output.value}`);
		}

		assert.deepEqual(answers, ["1=old", "2=other", "3=applied", "4=new"]);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

/** 写操作拒绝、无效输入、同批重复 ID 和取消均不能触发额外修改 */
async function excludeWrites(): Promise<void> {
	const cancel: AbortController = new AbortController();
	let writes: number = 0;
	/** 模拟授权期间收到取消 */
	function stop(): string {
		cancel.abort();
		return "denied";
	}

	/** 记录实际进入的修改次数 */
	function write(): string {
		writes++;
		return "applied";
	}

	const inputSchema: z.ZodType<{ path: string }> = z.strictObject({ path: z.literal("A") });
	const tools: ToolSet = {
		applyPatch: tool({ inputSchema, execute: write }), execCommand: tool({ inputSchema, execute: stop }),
	};
	const events: TToolEvent[] = [];
	const emit: (event: TToolEvent) => void = events.push.bind(events);
	const patch: TCall = call("applyPatch", "patch");
	await assert.rejects(dispatchTools([patch, patch], tools, [], cancel.signal, emit), /配对/u);
	assert.equal(events.length, 0);
	const invalid: ToolModelMessage = await dispatchTools([
		call("applyPatch", "schema", "B"), call("constructor", "hidden"),
	], tools, [], cancel.signal, emit);
	assert.equal(invalid.content.length, 2);
	for (const item of invalid.content) {
		assert.equal(item.output.type, "error-text");
	}

	const hidden: ToolModelMessage = await dispatchTools([patch], {}, [], cancel.signal, emit);
	assert.equal(hidden.content[0]?.output.type, "error-text");
	await assert.rejects(dispatchTools([call("execCommand", "stop"), patch], tools, [], cancel.signal, emit),
		{ name: "AbortError" });
	assert.equal(writes, 0);
}

/** 验证等待软超时时保留成对结果但不执行同批依赖读取 */
async function incompleteWait(): Promise<void> {
	let reads: number = 0;
	/** 模拟软等待已到期但作业仍活动 */
	function wait(): object {
		return { status: "running", sessionId: "J7" };
	}

	/** 记录是否读取了尚未更新的产物 */
	function read(): string {
		reads++;
		return "旧内容";
	}

	const tools: ToolSet = {
		writeStdin: tool({ inputSchema: z.object({ sessionId: z.string(), waitForExit: z.boolean() }), execute: wait }),
		readFile: tool({ inputSchema: z.object({ path: z.string() }), execute: read }),
	};
	const observe: TCall = {
		type: "tool-call", dynamic: true, toolName: "writeStdin", toolCallId: "wait",
		input: { sessionId: "J7", waitForExit: true },
	};
	const events: TToolEvent[] = [];
	const result: ToolModelMessage = await dispatchTools([observe, call("readFile", "read")], tools,
		[], new AbortController().signal, events.push.bind(events));
	assert.equal(reads, 0);
	assert.equal(result.content.length, 2);
	assert.equal(result.content[1]?.output.type, "error-text");
	assert.match(result.content[1].output.value, /waitForExit/u);
	assert.equal(events[2]?.type, "tool-call");
	assert.equal(events[3]?.type, "tool-error");
}

void test("dispatchTools 在 waitForExit 未结算时跳过依赖调用并配对回交", incompleteWait);
void test("dispatchTools 并发相邻查询且在 applyPatch 前后读到正确字节，结果按 ID 回交", readWriteBarrier);
void test("dispatchTools 对隐藏工具、无效输入、重复 ID 和取消不派发写入", excludeWrites);
