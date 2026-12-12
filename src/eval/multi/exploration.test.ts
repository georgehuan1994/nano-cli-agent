import assert from "node:assert/strict";
import { resolve } from "node:path";
import { type Mock, test, type TestContext } from "node:test";

import { z } from "zod";

import { SessionHistory } from "../../agent/context/sessionHistory.js";
import { ExecutionSession } from "../../agent/execution/session.js";
import { runAgent, type TToolEvent } from "../../agent/runAgent.js";
import { MockExecutionBackend } from "./backend.js";
import type { IMockDirectory, IWorkspaceOperation } from "./workspace.js";

interface IProbeCall {
	/** 当前策略向模型请求的查询工具 */
	name: "findFiles" | "searchFiles" | "readFile";
	/** 当前查询的真实工具参数 */
	input: Record<string, string | number>;
}

interface IProbeCost {
	/** 含首次把完整定位证据交给模型的那次请求 */
	requests: number;
	/** 每次 Chat 请求中工具正文的 UTF-8 字节数之和，含重复上下文 */
	bytes: number;
	/** 未指定目录或路径过滤的内容搜索次数 */
	unfiltered: number;
}

const fixture: IMockDirectory = {
	"a": {
		"send.ts": "export function send() {\n  return postal()\n}",
		"caller.ts": "// 纸质通知\nsend()",
		"send.test.ts": "test('纸质通知', () => send())",
	},
	"b": {
		"send.ts": "export function send() {\n  return smtp()\n}",
		"caller.ts": "// 邮件通知\nsend()",
		"send.test.ts": "test('发送失败', () => send())",
	},
	"examples.md": ("调用示例 send() " + "示例".repeat(24) + "\n").repeat(8),
};

/**
 * 生成离线 Chat Completions 响应中的单个工具调用
 * @param call 当前策略的查询项
 * @param index 同批调用的声明顺序
 */
function chatCall(call: IProbeCall, index: number): object {
	return { index, id: call.name + String(index), type: "function",
		function: { name: call.name, arguments: JSON.stringify(call.input) } };
}

/**
 * 使用真实请求适配器和执行会话，在发送端衡量固定工具策略的定位成本
 * @param context 为每次运行恢复 fetch
 * @param batches 根据同一题目预设的逐步调用
 */
async function probe(context: TestContext, batches: IProbeCall[][]): Promise<IProbeCost> {
	const operations: IWorkspaceOperation[] = [];
	const executionSession: ExecutionSession = new ExecutionSession({
		workspaceRoot: resolve("/nca-probe"), backend: new MockExecutionBackend(fixture, [], operations),
	});
	const cost: IProbeCost = { requests: 0, bytes: 0, unfiltered: 0 };
	const failures: string[] = [];

	/**
	 * 在真实发出的请求中核对代码、调用者及邻近测试，不以最终回答代替证据
	 * @param input Chat 请求地址
	 * @param init 已序列化的请求
	 */
	async function respond(input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> {
		const request: Request = new Request(input, init);
		const messages: unknown = await request.json();
		const results: string[] = [];
		for (const message of z.object({ messages: z.array(z.object({
			role: z.string(), content: z.unknown(),
		})) }).parse(messages).messages) {
			if (message.role === "tool") {
				const content: string = z.string().parse(message.content);
				cost.bytes += Buffer.byteLength(content);
				results.push(content);
			}
		}

		const evidence: string = results.join("\n").replaceAll("\\\\", "/");
		const located: boolean = evidence.includes("b/send.ts") && evidence.includes("return smtp()") &&
			evidence.includes("b/caller.ts") && evidence.includes("邮件通知") &&
			evidence.includes("b/send.test.ts") && evidence.includes("发送失败");
		const calls: IProbeCall[] | undefined = batches[cost.requests];
		assert.equal(located, calls === undefined);
		cost.requests++;
		const delta: object = calls === undefined ? { role: "assistant", content: "已定位" }
			: { role: "assistant", tool_calls: calls.map(chatCall) };
		const response: object = { id: "probe", model: "probe", created: 1,
			choices: [{ index: 0, delta, finish_reason: calls === undefined ? "stop" : "tool_calls" }] };
		return new Response("data: " + JSON.stringify(response) + "\n\ndata: [DONE]\n\n",
			{ headers: { "Content-Type": "text/event-stream" } });
	}

	/**
	 * 只计入已由运行时执行的无过滤全文查询，拒绝工具错误
	 * @param event 真实派发的调用与回执
	 */
	function observe(event: TToolEvent): void {
		if (event.type === "tool-error") {
			failures.push(event.toolName);
		} else if (event.type === "tool-result" && event.toolName === "searchFiles" && event.input instanceof Object &&
			!("glob" in event.input) && !("directory" in event.input)) {
			cost.unfiltered++;
		}
	}

	/** 忽略结束时的固定文字 */
	function discard(): void {}

	const stub: Mock<typeof fetch> = context.mock.method(globalThis, "fetch", respond);
	try {
		await runAgent({ modelName: "probe", apiKey: "offline", baseURL: "https://offline.invalid/v1" },
			new SessionHistory(), "定位邮件通知的 send() 实现、调用者和邻近失败测试。",
			{ executionSession, onToken: discard, onToolEvent: observe });
		assert.deepEqual(failures, []);
		for (const operation of operations) {
			assert.ok(operation.kind === "search" || operation.kind === "read");
		}

		return cost;
	} finally {
		stub.mock.restore();
		await executionSession.close();
	}
}

/**
 * 相同检出对照全文检索和按路径过滤的检索，不调用真实模型
 * @param context 记录实际进入请求的回传数据量
 */
async function compareExploration(context: TestContext): Promise<void> {
	const baseline: IProbeCost = await probe(context, [
		[{ name: "searchFiles", input: { query: "send()" } }],
		[
			{ name: "readFile", input: { path: "a/caller.ts" } }, { name: "readFile", input: { path: "b/caller.ts" } },
			{ name: "readFile", input: { path: "a/send.ts" } }, { name: "readFile", input: { path: "b/send.ts" } },
		],
	]);
	const filtered: IProbeCost = await probe(context, [[
		{ name: "findFiles", input: { glob: "**/send*.ts" } },
		{ name: "searchFiles", input: { query: "send()", glob: "**/*.ts", contextLines: 1 } },
	]]);
	context.diagnostic(JSON.stringify({ baseline, filtered }));
	assert.equal(baseline.unfiltered, 1);
	assert.equal(filtered.unfiltered, 0);
	assert.ok(filtered.requests < baseline.requests);
	assert.ok(filtered.bytes < baseline.bytes);
}

void test("runAgent 同名实现离线对照记录定位前 Chat 请求与工具正文 UTF-8 字节", compareExploration);
