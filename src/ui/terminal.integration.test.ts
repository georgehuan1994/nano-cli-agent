import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";

import type { IRunningProcess, TBackendExit, TBackendStart, TOutputChannel } from "../agent/execution/types.js";
import { startWindowsHost } from "../agent/execution/windows/host.js";
import { windowsChildEnvironment } from "../agent/execution/windows/invocation.js";

const cliEntry: string = fileURLToPath(new URL("../cli.ts", import.meta.url));
const launcher: string = fileURLToPath(new URL("../../dist/native/nano-windows-launcher.exe", import.meta.url));
const hasConpty: boolean = process.platform === "win32" && process.arch === "x64" && existsSync(launcher);

interface IChatBody {
	/** 回环模拟网关收到的对话消息 */
	messages: {
		/** 请求消息的角色，用于判断 SDK 是否已经执行工具 */
		role: string;
		/** 工具结果 JSON 或会话消息 */
		content?: string;
	}[];
}

/**
 * 用无凭据的回环响应模拟模型选择 PTY 和读取工具结果
 * @param request 本地 Chat Completions 请求
 * @param response 返回给 AI SDK 的 SSE 流
 */
async function reply(request: IncomingMessage, response: ServerResponse): Promise<void> {
	let body: string = "";
	request.setEncoding("utf8");
	for await (const chunk of request as AsyncIterable<string>) {
		body += chunk;
	}

	const data: IChatBody = JSON.parse(body) as IChatBody;
	const finished: boolean = data.messages.at(-1)?.role === "tool";
	const command: string = [
		"Write-Output ('stage' + '3-ready:' + $PID)",
		"$line = [Console]::ReadLine()",
		"Write-Output ('pty' + '-echo:' + $line)",
		"$null = [Console]::ReadLine()",
	].join("; ");
	const result: string = data.messages.at(-1)?.content ?? "";
	const delta: object = finished ? { role: "assistant", content: `PTY job returned ${result}` } : {
		role: "assistant",
		tool_calls: [{
			index: 0, id: "pty-smoke", type: "function",
			function: {
				name: "execCommand",
				arguments: JSON.stringify({
					command, description: "stage3-probe-approval", inputMode: "pty",
					yieldTimeMs: 0, timeoutMs: 20_000, hostReason: "在本机验证交互终端",
				}),
			},
		}],
	};
	const chunk: object = {
		id: "stage3-smoke", model: "fixture", created: 1,
		choices: [{ index: 0, delta, finish_reason: finished ? "stop" : "tool_calls" }],
	};
	response.writeHead(200, { "Content-Type": "text/event-stream" });
	response.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
}

/**
 * 包装测试服务的异步响应，使失败也能结束 HTTP 请求
 * @param request 回环测试请求
 * @param response 测试服务响应
 */
function handleRequest(request: IncomingMessage, response: ServerResponse): void {
	/** 在模拟请求失败时结束本次响应 */
	function fail(): void {
		response.destroy();
	}

	void reply(request, response).catch(fail);
}

/** 从真实控制台操作 CLI 的宿主审批、键盘输入与撤销 */
async function interactiveConpty(): Promise<void> {
	const scratch: string = await mkdtemp(join(await realpath(tmpdir()), "nano-phase3-"));
	const workspace: string = join(scratch, "workspace");
	const server: Server = createServer(handleRequest);
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	let job: IRunningProcess | undefined;
	let transcript: string = "";
	const decoder: TextDecoder = new TextDecoder();
	/**
	 * 记录渲染器写到外层 ConPTY 的真实字节
	 * @param channel 由宿主确认的标准流来源
	 * @param bytes 新输出片段
	 */
	function capture(channel: TOutputChannel, bytes: Uint8Array): void {
		if (channel === "terminal") {
			transcript += decoder.decode(bytes, { stream: true });
		}
	}

	/**
	 * 等待具有唯一标记的实际终端文本
	 * @param marker 预期可在一帧内出现的文本
	 * @param since 从这个原始输出位置开始查找
	 */
	async function waitFor(marker: string | RegExp, since: number = 0): Promise<string> {
		const deadline: number = performance.now() + 7_000;
		let text: string = stripVTControlCharacters(transcript.slice(since));
		while (text.search(marker) < 0 && performance.now() < deadline) {
			await delay(15);
			text = stripVTControlCharacters(transcript.slice(since));
		}

		assert.ok(text.search(marker) >= 0, text.slice(-3_000));
		return text;
	}

	try {
		await mkdir(workspace);
		const address: ReturnType<Server["address"]> = server.address();
		const port: number | undefined = typeof address === "object" ? address?.port : undefined;
		assert.ok(port !== undefined);
		const result: TBackendStart = await startWindowsHost({
			workspaceRoot: workspace, cwd: workspace, program: process.execPath, inputMode: "pty",
			args: ["--no-experimental-ffi", "--import", import.meta.resolve("tsx"), cliEntry],
			env: {
				...windowsChildEnvironment(workspace, scratch),
				OPENAI_BASE_URL: `http://127.0.0.1:${String(port)}/v1`,
				OPENAI_API_KEY: "local-fixture", OPENAI_MODEL: "fixture",
			},
		}, capture, AbortSignal.timeout(8_000));
		assert.equal(result.status, "started", JSON.stringify(result));
		const interactiveJob: IRunningProcess = result.process;
		job = interactiveJob;
		/**
		 * 在同一个真实控制台发送用户输入
		 * @param chars 键盘字符或转义序列
		 */
		async function press(chars: string): Promise<void> {
			await interactiveJob.writeStdin(chars, AbortSignal.timeout(2_000));
		}

		await waitFor("Nano");
		await press("cancel terminal\r");
		await waitFor("【拒绝】");
		await press("\u001b");
		await waitFor("可以继续输入");
		const approvalStart: number = transcript.length;
		await press("run terminal\r");
		await waitFor("stage3-probe-approval", approvalStart);
		await press("\u001b[C");
		await waitFor("【仅本次】", approvalStart);
		await press("\r");
		await waitFor("PTY job returned");
		await press("\u001b[17~");
		const pidMarker: RegExp = /stage3-ready:(?<pid>\d+)/u;
		const terminalText: string = await waitFor(pidMarker);
		const pid: number = Number(pidMarker.exec(terminalText)?.groups?.["pid"]);
		assert.ok(Number.isSafeInteger(pid) && pid > 0);
		await press("terminal-input\r");
		await waitFor("pty-echo:terminal-input");
		await press("\u001b[17~");
		await delay(80);
		await press("/permissions workspace\r");
		await waitFor("宿主权限已收回");
		/** 核对界面报告撤销完成后对应的宿主进程确已退出 */
		function queryPtyProcess(): void {
			process.kill(pid, 0);
		}

		assert.throws(queryPtyProcess, { code: "ESRCH" });
		await press("\u0003");
		const exited: TBackendExit = await Promise.race([job.exited, delay(6_000, undefined, { ref: false })])
			?? { status: "spawn_failed", message: "终端未按时退出" };
		assert.deepEqual(exited, { status: "exited", exitCode: 0 });
		assert.ok(transcript.includes("\u001b[?1049l"));
	} finally {
		await job?.stop();
		server.closeAllConnections();
		server.close();
		await rm(scratch, { recursive: true, force: true });
	}
}

void test("OpenTUI 在真实 ConPTY 上取消、批准、输入并撤销宿主作业",
	{ skip: !hasConpty }, interactiveConpty);
