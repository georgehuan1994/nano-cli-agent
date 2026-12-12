import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";

import { startLinuxProcess } from "../../agent/execution/linux/process.js";
import type { IRunningProcess, TBackendStart, TOutputChannel } from "../../agent/execution/types.js";
import { startWindowsHost } from "../../agent/execution/windows/host.js";
import { type ISessionEvent, parseSessionEvent } from "../../agent/sessions/events.js";
import { type ITarget, repository } from "./target.js";

export const profile: string = "v0-offline";

/**
 * 从本轮的真实输入和落盘结果交叉验证固定脚本只执行了一次
 * @param state 隔离的 CLI 会话目录
 * @param prompt 本题给用户展示的需求
 * @param requests 网关实际收到的请求数
 */
function verifyJournal(state: string, prompt: string, requests: number): void {
	const ids: string[] = readdirSync(state);
	assert.equal(ids.length, 1);
	const path: string = join(state, ids[0] ?? "", "events.jsonl");
	const events: ISessionEvent[] = readFileSync(path, "utf8").trim().split("\n").map(parseSessionEvent);
	const types: string[] = [];
	for (const { data } of events) {
		types.push(data.type);
		if (data.type === "turn.started") {
			assert.equal(data.prompt, prompt);
		} else if (data.type === "operation.finished") {
			assert.partialDeepStrictEqual(data.result, { status: "applied" });
		} else if (data.type === "turn.finished") {
			assert.equal(data.status, "completed");
			assert.equal(data.budget?.requests, requests);
		}
	}

	assert.deepEqual(types, [
		"session.created", "turn.started", "tool.started", "operation.started", "operation.finished", "turn.finished",
	]);
}

/**
 * 用临时 profile 启动交互 CLI，回环网关只提供固定补丁和一句不能用于评分的成功宣称
 * @param target 可写检出及独立设置和会话目录
 * @param prompt 通过终端发送的用户需求
 * @param patch 回环网关给出的 applyPatch 参数
 */
export async function replay(target: ITarget, prompt: string, patch: string): Promise<void> {
	const { root, cwd, env }: ITarget = target;
	const home: string = process.platform === "win32" ? join(root, ".nano-cli-agent") : join(root, "nano-cli-agent");
	const state: string = process.platform === "win32" ? join(home, "state") : join(root, "state", "nano-cli-agent");
	const requests: string[] = [];
	/**
	 * 只记录脱敏的请求类别，保留真实 HTTP 次数和工具结果
	 * @param request 兼容网关收到的请求
	 * @param response 发给 CLI 的 SSE 流
	 */
	function reply(request: IncomingMessage, response: ServerResponse): void {
		let body: string = "";
		/**
		 * 收集当前一次请求，结束后丢弃原文
		 * @param chunk 当前 UTF-8 片段
		 */
		function collect(chunk: string): void {
			body += chunk;
		}

		/** 首次返回真实工具调用，第二步给出固定文本 */
		function send(): void {
			const first: boolean = requests.length === 0;
			requests.push(first && body.includes(prompt) ? "prompt" : body.includes("applied") ? "applied" : "other");
			const delta: object = first ? { role: "assistant", tool_calls: [{
				index: 0, id: "edit", type: "function", function: { name: "applyPatch", arguments: JSON.stringify({ patch }) },
			}] } : { role: "assistant", content: "V0_DONE 全部通过" };
			const frame: object = {
				id: "v0", model: profile, created: 1,
				choices: [{ index: 0, delta, finish_reason: first ? "tool_calls" : "stop" }],
			};
			response.writeHead(200, { "Content-Type": "text/event-stream" });
			response.end(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`);
		}

		request.setEncoding("utf8").on("data", collect).on("end", send);
	}

	const gateway: Server = createServer(reply);
	let terminal: IRunningProcess | undefined;
	let output: string = "";
	/**
	 * 等待终端绘制目标文本或实际退出，超时保留最后一屏的诊断
	 * @param marker 等待的固定文本
	 */
	async function waitFor(marker: string): Promise<void> {
		const deadline: number = performance.now() + 30_000;
		while (performance.now() < deadline) {
			if (stripVTControlCharacters(output).includes(marker)) {
				return;
			}

			await delay(25);
		}

		assert.fail(stripVTControlCharacters(output).slice(-1200));
	}

	const decoder: TextDecoder = new TextDecoder();
	/**
	 * 截取当前终端的有限输出
	 * @param channel 真实终端的输出通道
	 * @param chunk ConPTY 或 PTY 的终端字节
	 */
	function capture(channel: TOutputChannel, chunk: Uint8Array): void {
		if (channel === "terminal" || channel === "stderr") {
			output = (output + decoder.decode(chunk, { stream: true })).slice(-32_768);
		}
	}

	try {
		gateway.listen(0, "127.0.0.1");
		await once(gateway, "listening");
		const address: ReturnType<Server["address"]> = gateway.address();
		const port: number | undefined = typeof address === "object" ? address?.port : undefined;
		assert.ok(port !== undefined);
		mkdirSync(home);
		writeFileSync(join(home, "settings.json"), JSON.stringify({
			schemaVersion: 2, defaultProfile: profile,
			providers: { local: {
				name: "Loopback", type: "openai-compatible", apiType: "chat-completions", apiKey: "fixture",
				baseURL: `http://127.0.0.1:${String(port)}/v1`,
				models: { [profile]: { id: profile, name: profile, toolCalling: true } },
			} },
		}));
		const args: string[] = [
			"--experimental-ffi", "--import", import.meta.resolve("tsx"), join(repository, "src", "cli.ts"),
		];
		const signal: AbortSignal = AbortSignal.timeout(60_000);
		const launch: TBackendStart = process.platform === "win32"
			? await startWindowsHost({
					workspaceRoot: cwd, cwd, inputMode: "pty", program: process.execPath, args, env,
				}, capture, signal)
			: await startLinuxProcess({
					workspaceRoot: cwd, cwd, inputMode: "pty", scope: "host", description: "离线复跑源码 CLI",
					action: { kind: "command", command: process.execPath },
				}, process.execPath, args, env, capture, signal);
		assert.equal(launch.status, "started", `${JSON.stringify(launch)} ${output}`);
		terminal = launch.process;
		await waitFor("Ask nca");
		await terminal.writeStdin(`${prompt}\r`, signal);
		await waitFor("V0_DONE");
		await terminal.writeStdin("/exit\r", signal);
		assert.deepEqual(await Promise.race([terminal.exited, delay(8_000, undefined, { ref: false })]),
			{ status: "exited", exitCode: 0 });
		terminal = undefined;
		verifyJournal(state, prompt, requests.length);
		assert.deepEqual(requests, ["prompt", "applied"]);
	} finally {
		gateway.close();
		gateway.closeAllConnections();
		await terminal?.stop();
	}
}
