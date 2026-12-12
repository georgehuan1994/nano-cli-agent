import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { createTestRenderer, type TestRendererSetup } from "@opentui/core/testing";

import { SessionStore } from "../agent/sessions/store.js";
import { MockExecutionBackend } from "../eval/multi/backend.js";
import type { IOpenAIConfig } from "../types.js";
import { TerminalController, type TTerminalMessage } from "./controller.js";
import { mountTerminal } from "./terminal.js";

/** 时间线验收中不能意外退出终端 */
function unexpectedExit(): void {
	assert.fail("交互中不应退出");
}

/**
 * 模拟一条经 SDK 解析的模型调用
 * @param index 批次位置
 * @param name 注册表中的工具
 * @param input 调用参数
 */
function call(index: number, name: string, input: object): object {
	return { index, id: name, type: "function", function: { name, arguments: JSON.stringify(input) } };
}

/**
 * 同时断言已定稿字符帧的单次出现和顺序
 * @param frame OpenTUI 实际绘制的字符
 */
function checkFrame(frame: string): void {
	let last: number = -1;
	for (const item of ["用户时间线", "正文甲", "读取 file.txt · 已完成", "补丁 file.txt · 已完成",
		"运行 verify · 退出 0", "正文乙"]) {
		const position: number = frame.indexOf(item);
		assert.ok(position > last, `${item} 顺序错误或不可见\n${frame}`);
		assert.equal(position, frame.lastIndexOf(item), frame);
		last = position;
	}

	assert.doesNotMatch(frame, /运行 verify · 通过/u);
	assert.match(frame, /缺少差异证据/u);
}

/**
 * 经由模型流、调度、真实日志和终端验证工具前后正文在恢复时也不移动
 * @param context 为当前用例隔离网关
 */
async function renderConversation(context: TestContext): Promise<void> {
	const root: string = await realpath(await mkdtemp(join(tmpdir(), "nano-transcript-")));
	const fixture: TestRendererSetup = await createTestRenderer({ width: 124, height: 38, kittyKeyboard: true });
	const store: SessionStore = new SessionStore(join(root, "state"));
	const config: IOpenAIConfig = {
		baseURL: "https://example.test/v1", apiKey: "fixture", modelName: "local", reasoningEffort: "medium",
	};
	const backend: MockExecutionBackend = new MockExecutionBackend({ "file.txt": "old\n" }, [
		{ command: "verify", cwd: ".", requires: { path: "file.txt", text: "new\n" } },
	], []);
	const requests: string[] = [];
	let finish: (() => void) | undefined;
	const patch: string = "*** Begin Patch\n*** Update File: file.txt\n@@\n-old\n+new\n*** End Patch";
	/**
	 * 用独立增量区分工具前的流式正文与最终流式回复
	 * @param input 网关地址
	 * @param init SDK 请求体
	 */
	function respond(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
		const url: string = input instanceof Request ? input.url : String(input);
		assert.ok(typeof init?.body === "string", url);
		requests.push(init.body);
		const step: number = requests.length;
		const events: object[] = step === 1 ? [
			{ role: "assistant", content: "正文" }, { content: "甲" },
			{ tool_calls: [call(0, "readFile", { path: "file.txt" }), call(1, "applyPatch", { patch })] },
		] : step === 2 ? [
			{ role: "assistant", tool_calls: [call(0, "execCommand", { command: "verify", description: "检查补丁" })] },
		] : [{ role: "assistant", content: "正文" }, { content: "乙" }];
		let stream: string = "";
		for (const delta of events) {
			const end: string | undefined = delta === events.at(-1) ? step < 3 ? "tool_calls" : "stop" : undefined;
			const chunk: object = {
				id: "test", created: 1, model: "local", choices: [{ index: 0, delta, finish_reason: end }],
			};
			stream += `data: ${JSON.stringify(chunk)}\n\n`;
		}

		const headers: Record<string, string> = { "Content-Type": "text/event-stream" };
		if (step !== 3) {
			return Promise.resolve(new Response(stream + "data: [DONE]\n\n", { headers }));
		}

		/**
		 * 在尾段已经到达而响应尚未关闭时留出键盘交互窗口
		 * @param sink 由用例显式关闭的网关流
		 */
		function start(sink: ReadableStreamDefaultController<Uint8Array>): void {
			sink.enqueue(Buffer.from(stream));
			/** 收到结束标记才允许最后一段正文定稿 */
			function endResponse(): void {
				finish = undefined;
				sink.enqueue(Buffer.from("data: [DONE]\n\n"));
				sink.close();
			}

			finish = endResponse;
		}

		return Promise.resolve(new Response(new ReadableStream({ start }), { headers }));
	}

	context.mock.method(globalThis, "fetch", respond);
	const controller: TerminalController = new TerminalController(config, root, "workspace", backend, store);
	const reopened: TerminalController = new TerminalController(config, root, "workspace", backend, store);
	const dispose: () => void = mountTerminal(fixture.renderer, controller, unexpectedExit);
	try {
		const turn: Promise<void> = controller.submit("用户时间线");
		const signal: AbortSignal = AbortSignal.timeout(4_000);
		while (controller.snapshot().streamingText !== "正文乙") {
			await delay(5, undefined, { signal });
		}

		await fixture.mockInput.pasteBracketedText("草稿");
		fixture.mockInput.pressEnter();
		fixture.mockInput.pressEnter();
		await fixture.flush();
		checkFrame(fixture.captureCharFrame());
		assert.match(fixture.captureCharFrame(), /Draft not sent/u);
		assert.ok(finish !== undefined);
		finish();
		await turn;
		await fixture.flush();
		checkFrame(fixture.captureCharFrame());
		assert.match(fixture.captureCharFrame(), /草稿/u);
		assert.equal(controller.snapshot().streamingText, undefined);
		assert.equal(requests.length, 3);
		assert.doesNotMatch(requests.at(-1) ?? "", /Background jobs have settled/u);
		const messages: readonly TTerminalMessage[] = controller.snapshot().messages;
		assert.equal(messages.length, 6);
		const id: string | undefined = controller.snapshot().sessionId;
		assert.ok(id !== undefined);
		fixture.mockInput.pressBackspace();
		fixture.mockInput.pressBackspace();
		fixture.resize(124, 94);
		fixture.mockInput.pressKey("o", { ctrl: true });
		await fixture.flush();
		const expanded: string = fixture.captureCharFrame();
		assert.match(expanded, /readFile · \d+ ms/u);
		assert.match(expanded, /applyPatch · 工作区/u);
		assert.match(expanded, /execCommand · 工作区 · 作业 .+ · \d+ ms · 退出码 0/u);
		assert.match(expanded, /测试通过/u);
		await controller.submit("/new");
		await reopened.initialize({ id });
		assert.equal(reopened.snapshot().sessionId, id);
		assert.equal(reopened.snapshot().sessionReadOnly, false);
		assert.deepEqual(reopened.snapshot().messages, messages);
		assert.equal(requests.length, 3);
	} finally {
		finish?.();
		dispose();
		await fixture.dispose();
		await controller.close();
		await reopened.close();
		await rm(root, { recursive: true, force: true });
	}
}

void test("OpenTUI 在读改、执行之间保留 SSE 正文顺序，重开不重复定稿或再次执行", renderConversation);
