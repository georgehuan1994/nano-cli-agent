import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";

import { render } from "ink";
import { createElement } from "react";

import { ExecutionSession } from "../agent/execution/session.js";
import { resolveWorkspaceRoot } from "../interactiveOptions.js";
import type { IOpenAIConfig } from "../types.js";
import { App } from "./App.js";

/** 测试终端无需切换真实设备的模式或生命周期 */
function noop(): void {}

/**
 * 在交互界面收回宿主权限、取消活跃轮次并继续对话
 * @param context 用于还原 fetch 的测试上下文
 */
async function useLocalPermissionsAndCancelFromKeyboard(context: TestContext): Promise<void> {
	const input: PassThrough = Object.assign(new PassThrough(), {
		isTTY: true, setRawMode: noop, ref: noop, unref: noop,
	});
	const output: PassThrough = Object.assign(new PassThrough(), { columns: 120 });
	const config: IOpenAIConfig = {
		baseURL: "https://gateway.example.com/v1", apiKey: "test-key", modelName: "test-model", reasoningEffort: "medium",
	};
	const requests: string[] = [];
	const gateway: EventEmitter = new EventEmitter();
	let transcript: string = "";
	/**
	 * 收集终端各次渲染，等待指定状态出现在界面上
	 * @param chunk 本次写入的终端文本
	 */
	function onFrame(chunk: string): void {
		transcript += chunk;
	}

	/**
	 * 等待 Ink 渲染指定文本并恢复输入框，避免在文本仍流式输出时发起下一轮
	 * @param text 用户应该看到的提示
	 */
	async function waitForPrompt(text: string): Promise<void> {
		const deadline: AbortSignal = AbortSignal.timeout(5_000);
		let at: number = transcript.indexOf(text);
		while (at < 0 || !transcript.includes("❯", at + text.length)) {
			await once(output, "data", { signal: deadline });
			at = transcript.indexOf(text);
		}
	}

	/**
	 * 模拟用户输入一段文本并按回车
	 * @param text 提交给 CLI 的提问
	 */
	async function submit(text: string): Promise<void> {
		input.write(text);
		await setImmediate();
		input.write("\r");
	}

	/**
	 * 保持第二个模型请求处于进行中，直到收到键盘触发的取消信号
	 * @param inputURL 请求目标
	 * @param init 请求选项
	 */
	async function mockFetch(inputURL: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> {
		const request: Request = new Request(inputURL, init);
		assert.equal(request.url, `${config.baseURL}/chat/completions`);
		requests.push(await request.text());
		if (requests.length === 2) {
			gateway.emit("running");
			await once(request.signal, "abort");
			request.signal.throwIfAborted();
		}

		const content: string = requests.length === 1 ? "first-answer" : "continued-answer";
		const chunk: object = {
			id: "test", created: 1, model: config.modelName,
			choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: "stop" }],
		};
		return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
			headers: { "Content-Type": "text/event-stream" },
		});
	}

	context.mock.method(globalThis, "fetch", mockFetch);
	output.setEncoding("utf8").on("data", onFrame);
	const original: string = process.cwd();
	const directory: string = mkdtempSync(join(tmpdir(), "nano-cli-ink-"));
	const executionSession: ExecutionSession = new ExecutionSession({
		workspaceRoot: resolveWorkspaceRoot(directory), initialScope: "host",
	});
	process.chdir(directory);
	let app: ReturnType<typeof render> | undefined;
	try {
		app = render(createElement(App, { config, executionSession }), {
			stdin: input as unknown as NodeJS.ReadStream,
			stdout: output as unknown as NodeJS.WriteStream,
			debug: true, patchConsole: false,
		});
		await waitForPrompt("写入范围 host");
		await setImmediate();
		await submit("first-turn");
		await waitForPrompt("first-answer");

		await submit("/permissions host");
		await waitForPrompt("可用权限命令为 /permissions workspace");
		assert.equal(executionSession.scope, "host");
		await submit("/permissions workspace");
		await waitForPrompt("宿主权限已收回");
		assert.equal(executionSession.scope, "workspace");
		assert.equal(requests.length, 1);

		const running: Promise<unknown[]> = once(gateway, "running", { signal: AbortSignal.timeout(5_000) });
		await submit("cancel-me");
		await running;
		input.write("\u001b");
		await waitForPrompt("已取消");
		await submit("follow-up");
		await waitForPrompt("continued-answer");
		assert.equal(requests.length, 3);
		const followUp: string | undefined = requests[2];
		assert.ok(followUp?.includes("first-turn") === true && followUp.includes("first-answer"));
		assert.ok(followUp.includes("follow-up") && !followUp.includes("cancel-me"));
		assert.ok(!followUp.includes("/permissions"));
	} finally {
		app?.unmount();
		app?.cleanup();
		await executionSession.close();
		input.destroy();
		output.destroy();
		process.chdir(original);
		rmSync(directory, { recursive: true, force: true });
	}
}

void test("Ink 只在本地处理 /permissions，按 Esc 取消后能继续对话", useLocalPermissionsAndCancelFromKeyboard);
