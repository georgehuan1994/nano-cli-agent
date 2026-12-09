import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";

import type {
	IRunningProcess, TBackendExit, TBackendStart, TExecutionResult, TOutputChannel,
} from "../agent/execution/types.js";
import { startWindowsHost } from "../agent/execution/windows/host.js";
import { type IWindowsInvocation, windowsChildEnvironment } from "../agent/execution/windows/invocation.js";

const cliEntry: string = fileURLToPath(new URL("../cli.ts", import.meta.url));
const launcher: string = fileURLToPath(new URL("../../dist/native/nano-windows-launcher.exe", import.meta.url));
const hasConpty: boolean = process.platform === "win32" && process.arch === "x64" && existsSync(launcher);
const installedBin: string | undefined = process.env["NANO_WINDOWS_PACKAGE_E2E_BIN"];

interface IChatMessage {
	/** 请求消息的角色，用于判断 SDK 是否已经执行工具 */
	role: string;
	/** 工具结果 JSON 或会话消息 */
	content?: string;
}

interface IChatBody {
	/** 回环模拟网关收到的对话消息 */
	messages: IChatMessage[];
}

/**
 * 识别本轮用户输入以选择固定的夹具场景
 * @param message 本轮请求的一个消息
 */
function isUserMessage(message: IChatMessage): boolean {
	return message.role === "user";
}

/**
 * 用回环响应固定模型的工具选择和参数，并返回便于终端断言的摘要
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
	const last: IChatMessage | undefined = data.messages.at(-1);
	const finished: boolean = last?.role === "tool";
	const prompt: string | undefined = [...data.messages].reverse().find(isUserMessage)?.content;
	const workspaceCheck: boolean = prompt === "check workspace";
	const command: string = workspaceCheck ? [
		"[IO.File]::WriteAllText((Join-Path $PWD 'inside.txt'), 'written in workspace')",
		"try { [IO.File]::WriteAllText((Join-Path $PWD '..\\outside.txt'), 'unexpected'); exit 41 } catch { exit 0 }",
	].join("; ") : [
		"Write-Output ('stage' + '3-ready:' + $PID)",
		"$line = [Console]::ReadLine()",
		"Write-Output ('pty' + '-echo:' + $line)",
		"$null = [Console]::ReadLine()",
	].join("; ");
	const result: TExecutionResult | undefined = finished
		? JSON.parse(last?.content ?? "null") as TExecutionResult
		: undefined;
	const summary: string = workspaceCheck ? `workspace-job-${result?.status ?? "unknown"}-${
		result !== undefined && "exitCode" in result ? String(result.exitCode) : "unknown"
	}` : `pty-job-${result?.status ?? "unknown"}`;
	const content: string = result?.message === undefined ? summary : `${summary}\n${result.message}`;
	const delta: object = finished ? { role: "assistant", content } : {
		role: "assistant",
		tool_calls: [{
			index: 0, id: `smoke-${String(data.messages.length)}`, type: "function",
			function: {
				name: "execCommand",
				arguments: JSON.stringify(workspaceCheck ? { command, description: "验证工作区写入边界", timeoutMs: 20_000 } : {
					command, description: "stage3-probe-approval", inputMode: "pty",
					yieldTimeMs: 0, timeoutMs: 30_000, hostReason: "在本机验证交互终端",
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

/**
 * 选择仓库源码或 Windows 安装生成的实际 npm 命令
 * @param workspace CLI 启动目录
 * @param scratch 工作区外的临时文件目录
 * @param port 回环模拟服务端口
 * @param bin 安装生成的 Windows 命令路径
 */
function invocation(workspace: string, scratch: string, port: number, bin?: string): IWindowsInvocation {
	const env: Record<string, string> = {
		...windowsChildEnvironment(workspace, scratch),
		OPENAI_BASE_URL: `http://127.0.0.1:${String(port)}/v1`,
		OPENAI_API_KEY: "local-fixture", OPENAI_MODEL: "fixture",
	};
	if (bin === undefined) {
		return {
			workspaceRoot: workspace, cwd: workspace, inputMode: "pty", env,
			program: process.execPath, args: ["--no-experimental-ffi", "--import", import.meta.resolve("tsx"), cliEntry],
		};
	}

	// 使用固定的 PowerShell 命令调用 pnpm 安装生成的 shim，安装路径通过环境传递
	return {
		workspaceRoot: workspace, cwd: workspace, inputMode: "pty",
		program: join(env["SystemRoot"] ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
		args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", "& $env:NANO_E2E_SHIM; exit $LASTEXITCODE"],
		env: { ...env, NANO_E2E_SHIM: bin },
	};
}

/**
 * 从真实控制台操作 CLI 的宿主审批、键盘输入与撤销
 * @param bin 安装生成的命令，省略时从源码启动
 */
async function interactiveConpty(bin?: string): Promise<void> {
	const scratch: string = await mkdtemp(join(await realpath(tmpdir()), "nano-conpty-"));
	const workspace: string = join(scratch, "workspace");
	const server: Server = createServer(handleRequest);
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

		assert.ok(text.search(marker) >= 0, [
			`未等到终端输出 ${String(marker)}`,
			`夹具 ${workspace}`,
			`入口 ${bin ?? cliEntry}`,
			text.slice(-3_000),
		].join("\n"));
		return text;
	}

	try {
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		await mkdir(workspace);
		const address: ReturnType<Server["address"]> = server.address();
		const port: number | undefined = typeof address === "object" ? address?.port : undefined;
		assert.ok(port !== undefined);
		const result: TBackendStart = await startWindowsHost(
			invocation(workspace, scratch, port, bin), capture, AbortSignal.timeout(8_000),
		);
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
		if (bin !== undefined) {
			const sentinel: string = join(scratch, "outside.txt");
			await writeFile(sentinel, "workspace fixture", "utf8");
			await press("check workspace\r");
			await waitFor("workspace-job-exited-0");
			assert.equal(await readFile(join(workspace, "inside.txt"), "utf8"), "written in workspace");
			assert.equal(await readFile(sentinel, "utf8"), "workspace fixture");
			const denyStart: number = transcript.length;
			await press("deny terminal\r");
			await waitFor("【拒绝】", denyStart);
			await press("\r");
			await waitFor("pty-job-denied", denyStart);
		}

		const cancelStart: number = transcript.length;
		await press("cancel terminal\r");
		await waitFor("【拒绝】", cancelStart);
		await press("\u001b");
		await waitFor("可以继续输入");
		const approvalStart: number = transcript.length;
		await press("run terminal\r");
		await waitFor("stage3-probe-approval", approvalStart);
		await press("\u001b[C");
		await waitFor("【仅本次】", approvalStart);
		await press("\r");
		await waitFor("F6 去交互终端", approvalStart);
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
		try {
			await job?.stop();
		} finally {
			server.closeAllConnections();
			server.close();
			if (await realpath(scratch) === scratch) {
				await rm(scratch, { recursive: true, force: true });
			}
		}
	}
}

/** 不让 node:test 上下文误作安装入口 */
async function interactiveSourceConpty(): Promise<void> {
	await interactiveConpty();
}

/** 安装场景是发布检查，缺少前置条件应失败 */
async function interactiveInstalledConpty(): Promise<void> {
	assert.ok(hasConpty, "安装包 E2E 需要 Windows x64 和测试启动器");
	assert.ok(installedBin !== undefined && installedBin.endsWith(".cmd"), "需要安装生成的 nano-cli-agent.cmd");
	await interactiveConpty(await realpath(installedBin));
}

if (installedBin === undefined) {
	void test("OpenTUI 在真实 ConPTY 上取消、批准、输入并撤销宿主作业",
		{ skip: !hasConpty }, interactiveSourceConpty);
} else {
	void test("Windows 安装命令验证 workspace 边界、宿主审批与 ConPTY 回收",
		{ timeout: 60_000 }, interactiveInstalledConpty);
}
