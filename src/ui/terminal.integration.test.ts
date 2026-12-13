import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";

import { EmbeddedTerminalRenderable } from "@opentui/core";
import { createTestRenderer, type TestRendererSetup } from "@opentui/core/testing";

import type {
	IRunningProcess, TBackendExit, TBackendStart, TExecutionResult, TOutputChannel,
} from "../agent/execution/types.js";
import { startWindowsHost } from "../agent/execution/windows/host.js";
import { type IWindowsInvocation, windowsChildEnvironment } from "../agent/execution/windows/invocation.js";
import { type ISessionEvent, parseSessionEvent } from "../agent/sessions/events.js";

const cliEntry: string = fileURLToPath(new URL("../cli.ts", import.meta.url));
const launcher: string = fileURLToPath(new URL("../../dist/native/nano-windows-launcher.exe", import.meta.url));
const hasConpty: boolean = process.platform === "win32" && process.arch === "x64" && existsSync(launcher);
const installedBin: string | undefined = process.env["NANO_WINDOWS_PACKAGE_E2E_BIN"];
const fixtureModel: string = "nca-conpty-model";
const reviewPrompt: string = "check workspace review";
const guide: string = "操作 说明.md";
const guideText: string = [
	"# preview-heading", "", "正文段落\n\n".repeat(20),
	"| 项目 | 结果 |", "| --- | --- |", "| 验收 | tablematch |", "",
].join("\n");

interface IChatMessage {
	/** 请求消息的角色，用于判断 SDK 是否已经执行工具 */
	role: string;
	/** 工具结果 JSON 或会话消息 */
	content?: string;
	/** 助手发起的工具调用编号及名称 */
	tool_calls?: readonly IChatToolCall[];
	/** 工具答复对应的助手调用编号 */
	tool_call_id?: string;
}

interface IChatToolCall {
	/** 网关交回并由 SDK 沿用的调用编号 */
	id: string;
	/** 由 Chat Completions 编码的调用名称 */
	function: {
		/** 实际执行的工具名 */
		name: string;
	};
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
 * 读取回环网关收到的请求消息
 * @param request 本地 Chat Completions 请求
 */
async function readChat(request: IncomingMessage): Promise<IChatBody> {
	let body: string = "";
	request.setEncoding("utf8");
	for await (const chunk of request as AsyncIterable<string>) {
		body += chunk;
	}

	return JSON.parse(body) as IChatBody;
}

/**
 * 发送一帧兼容网关流
 * @param response 返回给 SDK 的 SSE 响应
 * @param delta 助手文本或工具调用
 * @param finished 是否已有最终答复，省略时保留当前流等待取消
 */
function sendChat(response: ServerResponse, delta: object, finished?: boolean): void {
	const chunk: object = {
		id: "nca-smoke", model: fixtureModel, created: 1,
		choices: [{
			index: 0, delta, finish_reason: finished === undefined ? undefined : finished ? "stop" : "tool_calls",
		}],
	};
	response.writeHead(200, { "Content-Type": "text/event-stream" });
	const frame: string = `data: ${JSON.stringify(chunk)}\n\n`;
	if (finished === undefined) {
		response.write(frame);
	} else {
		response.end(`${frame}data: [DONE]\n\n`);
	}
}

/**
 * 用回环响应固定模型的工具选择和参数，并返回便于终端断言的摘要
 * @param request 本地 Chat Completions 请求
 * @param response 返回给 AI SDK 的 SSE 流
 */
async function reply(request: IncomingMessage, response: ServerResponse): Promise<void> {
	const data: IChatBody = await readChat(request);
	const last: IChatMessage | undefined = data.messages.at(-1);
	const finished: boolean = last?.role === "tool";
	const prompt: string | undefined = [...data.messages].reverse().find(isUserMessage)?.content;
	const workspaceCheck: boolean = prompt === "check workspace" || prompt === reviewPrompt;
	const command: string = workspaceCheck ? [
		"[IO.File]::WriteAllText((Join-Path $PWD 'inside.txt'), 'written in workspace')",
		"try { [IO.File]::WriteAllText((Join-Path $PWD '..\\outside.txt'), 'unexpected'); exit 41 } catch { exit 0 }",
	].join("; ") : [
		"Write-Output ('stage' + '3-ready:' + $PID)",
		"$line = [Console]::ReadLine()",
		"Write-Output ('pty' + '-echo:' + $line)",
		"[Console]::TreatControlCAsInput = $true",
		"Write-Output ('pty' + '-awaiting-key')",
		"$key = [Console]::ReadKey($true)",
		"Write-Output ('pty' + '-key:' + [int][char]$key.KeyChar)",
		"$null = [Console]::ReadLine()",
	].join("; ");
	const result: TExecutionResult | undefined = finished
		? JSON.parse(last?.content ?? "null") as TExecutionResult
		: undefined;
	const summary: string = workspaceCheck ? `workspace-job-${result?.status ?? "unknown"}-${
		result !== undefined && "exitCode" in result ? String(result.exitCode) : "unknown"
	}` : `pty-job-${result?.status ?? "unknown"}`;
	const report: string = result?.message === undefined ? summary : `${summary}\n${result.message}`;
	const content: string = prompt === reviewPrompt ? `${report}\n\n[本地说明](${encodeURI(guide)})` : report;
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
	sendChat(response, delta, finished);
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
 * 在独立用户目录中配置回环网关
 * @param profile 真实终端进程使用的用户目录
 * @param port 回环模拟服务端口
 */
function writeFixtureSettings(profile: string, port: number): void {
	const directory: string = join(profile, ".nano-cli-agent");
	mkdirSync(directory, { recursive: true });
	writeFileSync(join(directory, "settings.json"), JSON.stringify({
		schemaVersion: 2,
		defaultProfile: fixtureModel,
		providers: {
			fixture: {
				name: "Fixture", type: "openai-compatible", apiType: "chat-completions",
				baseURL: `http://127.0.0.1:${String(port)}/v1`, apiKey: "local-fixture",
				models: { [fixtureModel]: { id: fixtureModel, name: fixtureModel, toolCalling: true } },
			},
		},
	}));
}

/**
 * 选择仓库源码或 Windows 安装生成的实际 npm 命令
 * @param workspace CLI 启动目录
 * @param scratch 工作区外的临时文件目录
 * @param port 回环模拟服务端口
 * @param bin 安装生成的 Windows 命令路径
 * @param args 源码启动参数或安装版的 resume 参数
 */
function invocation(
	workspace: string, scratch: string, port: number, bin?: string, ...args: readonly string[]
): IWindowsInvocation {
	const profile: string = join(scratch, "profile");
	writeFixtureSettings(profile, port);
	const env: Record<string, string> = {
		...windowsChildEnvironment(workspace, scratch),
		USERPROFILE: profile,
	};
	if (bin === undefined) {
		return {
			workspaceRoot: workspace, cwd: workspace, inputMode: "pty", env,
			program: process.execPath,
			args: ["--no-experimental-ffi", "--import", import.meta.resolve("tsx"), cliEntry, ...args],
		};
	}

	// 使用固定的 PowerShell 命令调用 pnpm 安装生成的 shim，安装路径和会话编号通过环境传递
	const id: string | undefined = args[0] === "resume" ? args[1] : undefined;
	const command: string = id === undefined ? "& $env:NANO_E2E_SHIM; exit $LASTEXITCODE"
		: "& $env:NANO_E2E_SHIM resume $env:NANO_E2E_SESSION_ID; exit $LASTEXITCODE";
	return {
		workspaceRoot: workspace, cwd: workspace, inputMode: "pty",
		program: join(env["SystemRoot"] ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
		args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command],
		env: { ...env, NANO_E2E_SHIM: bin, ...(id === undefined ? {} : { NANO_E2E_SESSION_ID: id }) },
	};
}

interface IConpty {
	/** 真实终端字节的当前位置 */
	readonly offset: () => number;
	/** 向活动会话输入真实按键 */
	readonly press: (chars: string) => Promise<void>;
	/** 等待终端出现唯一标记 */
	readonly waitFor: (marker: string | RegExp, since?: number, timeoutMs?: number) => Promise<string>;
	/** 底层作业，负责退出和清理 */
	readonly job: IRunningProcess;
	/** 获取完整的终端字节 */
	readonly output: () => string;
}

/**
 * 启动真实 ConPTY 供宿主审批和自开发用例共用
 * @param request 本次源码或安装入口的启动参数
 */
async function startConpty(request: IWindowsInvocation): Promise<IConpty> {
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
	 * @param timeoutMs 启动和已经就绪后的操作使用不同等待时间
	 */
	async function waitFor(marker: string | RegExp, since: number = 0, timeoutMs: number = 7_000): Promise<string> {
		/**
		 * 文字标记按原样对比，带加号的快捷键不能被解释为正则
		 * @param value 已移除终端控制序列的输出
		 */
		function found(value: string): boolean {
			return typeof marker === "string" ? value.includes(marker) : value.search(marker) >= 0;
		}

		const deadline: number = performance.now() + timeoutMs;
		let text: string = stripVTControlCharacters(transcript.slice(since));
		while (!found(text) && performance.now() < deadline) {
			await delay(15);
			text = stripVTControlCharacters(transcript.slice(since));
		}

		assert.ok(found(text), [
			`未等到终端输出 ${String(marker)}`,
			`夹具 ${request.workspaceRoot}`,
			`入口 ${request.program}`,
			text.slice(-3_000),
		].join("\n"));
		return text;
	}

	const result: TBackendStart = await startWindowsHost(request, capture, AbortSignal.timeout(8_000));
	assert.equal(result.status, "started", JSON.stringify(result));
	const job: IRunningProcess = result.process;

	/**
	 * 在同一个真实控制台发送用户输入
	 * @param chars 键盘字符或转义序列
	 */
	function press(chars: string): Promise<void> {
		return job.writeStdin(chars, AbortSignal.timeout(2_000));
	}

	/** 标记下次断言开始读取的位置 */
	function offset(): number {
		return transcript.length;
	}

	/** 汇总真实终端返回的字节 */
	function output(): string {
		return transcript;
	}

	return { press, waitFor, offset, output, job };
}

/**
 * 通过普通命令退出，独立于夹具当前是否已武装 Ctrl+C
 * @param terminal 活动的会话界面
 */
async function exitConpty(terminal: IConpty): Promise<void> {
	await terminal.press("/exit\r");
	const result: TBackendExit | undefined =
		await Promise.race([terminal.job.exited, delay(6_000, undefined, { ref: false })]);
	assert.deepEqual(result, { status: "exited", exitCode: 0 });
}

/**
 * 准备安装版专用的实际 Git 工作树，一个文件同时有暂存和未暂存差异
 * @param workspace Windows 发布包启动使用的独立工作目录
 */
async function prepareInstalledReview(workspace: string): Promise<void> {
	/**
	 * 使用夹具身份和配置写入历史，避开本机的 Git 签名和钩子
	 * @param args 本次 Git 操作的独立参数
	 */
	function git(...args: string[]): void {
		execFileSync("git", [
			"-c", "core.autocrlf=false", "-c", "core.hooksPath=NUL", "-c", "commit.gpgSign=false",
			"-c", "user.name=Nano Fixture", "-c", "user.email=noreply@example.invalid", ...args,
		], { cwd: workspace, windowsHide: true });
	}

	const mixed: string = join(workspace, "A-mixed.txt");
	git("init", "--quiet");
	await writeFile(join(workspace, ".git", "info", "exclude"), "/.nano-cli-agent-history.jsonl\n", "utf8");
	await writeFile(mixed, "BASE-LINE\n", "utf8");
	// 说明文档随基线提交，不能改变待审阅文件的选择顺序
	await writeFile(join(workspace, guide), guideText, "utf8");
	git("add", "--", "A-mixed.txt", guide);
	git("commit", "--quiet", "-m", "fixture");
	await writeFile(mixed, "STAGED-LINE\n", "utf8");
	git("add", "--", "A-mixed.txt");
	await writeFile(mixed, "WORKTREE-LINE\n", "utf8");
	await writeFile(join(workspace, "B-untracked.txt"), "UNTRACKED-LINE\n", "utf8");
}

/**
 * 在终端保存选中差异行的批注并核对累计数量
 * @param terminal 当前处于改动页的安装版终端
 * @param path 当前选择的 Git 相对路径
 * @param text 要保存的批注内容
 * @param count 保存后应带回对话的批注数量
 */
async function addInstalledReviewComment(terminal: IConpty, path: string, text: string, count: number): Promise<void> {
	const { press, waitFor, offset }: IConpty = terminal;
	const editStart: number = offset();
	await press("c");
	await waitFor(`批注 · ${path} · L1`, editStart);
	await press(text);
	const saveStart: number = offset();
	await press("\r");
	await waitFor(`${String(count)} 条批注带回草稿`, saveStart);
}

/**
 * 重放 ConPTY 增量绘制，只在当前尺寸同一帧出现全部目标时返回
 * @param terminal 真实安装包产生的终端输出
 * @param since 本次按键前的字节流位置
 * @param width 当前终端列数
 * @param height 当前终端行数
 * @param markers 需要同屏出现的短文本
 */
async function installedFrame(
	terminal: IConpty, since: number, width: number, height: number, ...markers: string[]
): Promise<string> {
	const fixture: TestRendererSetup = await createTestRenderer({ width, height });
	try {
		const screen: EmbeddedTerminalRenderable = new EmbeddedTerminalRenderable(fixture.renderer.root.ctx, {
			width, height, cols: width, rows: height,
		});
		fixture.renderer.root.add(screen);
		await fixture.flush();
		const deadline: number = performance.now() + 7_000;
		let offset: number = 0;
		let frame: string = "";
		/**
		 * 仅检查最新的完整画面，不能拼接不同状态的文本
		 * @param marker 需要在当前帧中定位的标记
		 */
		function visible(marker: string): boolean {
			return frame.includes(marker);
		}

		do {
			const data: string = terminal.output();
			if (data.length > offset) {
				// 原生终端会用光标定位跳过未改动的空格，只看去除控制符的输出会把相邻词粘起来
				screen.write(data.slice(offset));
				offset = data.length;
				await fixture.flush();
				frame = screen.screen().text;
				if (offset > since && markers.every(visible)) {
					return frame;
				}
			}

			await delay(25);
		} while (performance.now() < deadline);

		throw new Error(`未等到同屏内容 ${JSON.stringify(markers)}\n${frame}`);
	} finally {
		await fixture.dispose();
	}
}

/**
 * 从真实回答进入只读 Markdown，在表格中查找后恢复并排对话与未提交草稿
 * @param terminal 已安装并完成首轮回答的终端
 */
async function verifyInstalledGuide(terminal: IConpty): Promise<void> {
	const { press, offset, job }: IConpty = terminal;
	assert.ok(job.resizeTerminal !== undefined);
	const draft: string = "reader-kept-draft";
	const typing: number = offset();
	await press(draft);
	await installedFrame(terminal, typing, 80, 23, draft, "本地说明");
	const open: number = offset();
	await press("\u001bOS");
	const narrow: string = await installedFrame(terminal, open, 80, 23, guide, "只读", "preview-heading");
	assert.doesNotMatch(narrow, /reader-kept-draft/u);
	const search: number = offset();
	await press("/tablematch\r");
	await installedFrame(terminal, search, 80, 23, "1/1", "/tablematch", "| tablematch |", "Esc 返回");
	const resize: number = offset();
	await job.resizeTerminal(120, 32, AbortSignal.timeout(2_000));
	await installedFrame(terminal, resize, 120, 32, draft, guide, "1/1", "/tablematch", "| tablematch |");
	const close: number = offset();
	await press("\u001b");
	const restored: string = await installedFrame(terminal, close, 120, 32, draft, "/diff 改动");
	assert.doesNotMatch(restored, /tablematch/u);
	const clear: number = offset();
	await press("\u0003");
	await installedFrame(terminal, clear, 120, 32, "Ask nca");
}

/**
 * 通过已安装 CLI 核对阅读差异、就地批注和实际重跑
 * @param terminal 已通过回环模型实际运行首条验证的终端
 * @param workspace Windows 发布包启动使用的独立工作目录
 */
async function verifyInstalledReview(terminal: IConpty, workspace: string): Promise<void> {
	const { press, waitFor, offset, job }: IConpty = terminal;
	assert.ok(job.resizeTerminal !== undefined);
	const index: string = join(workspace, ".git", "index");
	const before: Buffer = await readFile(index);
	await verifyInstalledGuide(terminal);
	const mixedStart: number = offset();
	await press("/diff\r");
	const mixed: string = await installedFrame(terminal, mixedStart, 120, 32, "P 预览", "+WORKTREE-LINE");
	assert.match(mixed, /暂存 · HEAD → 索引/u);
	assert.match(mixed, /未暂存 · 索引 → 工作树/u);
	assert.match(mixed, /\+STAGED-LINE/u);
	const previewStart: number = offset();
	await press("p");
	const actual: string = await installedFrame(terminal, previewStart, 120, 32,
		"只读", "A-mixed.txt", "全文", "WORKTREE-LINE");
	assert.doesNotMatch(actual, /STAGED-LINE|BASE-LINE/u);
	const back: number = offset();
	await press("\u001b");
	await installedFrame(terminal, back, 120, 32, "A-mixed.txt", "+STAGED-LINE", "+WORKTREE-LINE");
	const firstComment: string = "NCA-MIXED-COMMENT";
	await addInstalledReviewComment(terminal, "A-mixed.txt", firstComment, 1);

	const untrackedStart: number = offset();
	await press("\u001b[C");
	const untracked: string = await waitFor("+UNTRACKED-LINE", untrackedStart);
	assert.match(untracked, /未跟踪 · 新增文件/u);
	const secondComment: string = "NCA-UNTRACKED-COMMENT";
	await addInstalledReviewComment(terminal, "B-untracked.txt", secondComment, 2);
	const draftStart: number = offset();
	await press("\r");
	const draft: string = await waitFor(secondComment, draftStart);
	assert.ok(draft.includes(firstComment));
	assert.match(draft, /摘录.*-BASE-LINE/u);
	assert.match(draft, /摘录.*\+UNTRACKED-LINE/u);
	const clearStart: number = offset();
	await press("\u0003");
	await waitFor("Ask nca", clearStart);
	assert.deepEqual(await readFile(index), before);
	assert.equal(await readFile(join(workspace, "A-mixed.txt"), "utf8"), "WORKTREE-LINE\n");
	assert.equal(await readFile(join(workspace, guide), "utf8"), guideText);

	// 清除首次验证产生的哨兵，只有真正执行原命令才能把它恢复
	await job.resizeTerminal(132, 34, AbortSignal.timeout(2_000));
	const sentinel: string = join(workspace, "inside.txt");
	await unlink(sentinel);
	const reviewStart: number = offset();
	await press("/review\r");
	await waitFor("R 重跑验证", reviewStart);
	const confirmStart: number = offset();
	await press("r");
	await waitFor("确认重新运行验证", confirmStart);
	assert.equal(existsSync(sentinel), false);
	const rerunStart: number = offset();
	await press("\r");
	// ConPTY 可能只重绘由「运行中」变为退出码的单元格
	await waitFor(/重跑 · (?:运行中[\s\S]*?)?退出 0/u, rerunStart);
	assert.equal(await readFile(sentinel, "utf8"), "written in workspace");
	const closeStart: number = offset();
	await press("\u001b");
	const returned: string = await installedFrame(terminal, closeStart, 132, 34, "Ask nca", "/review 验证");
	assert.match(returned, /本轮结束 · 退出 0.*\/diff 改动.*\/review 验证/u);
	assert.doesNotMatch(returned, /确认重新运行验证|重跑 · 通过/u);
}

/**
 * 从真实控制台运行独立的宿主审批或终端审阅用例
 * @param bin 安装生成的命令，省略时从源码启动
 * @param scenario 待验收的交互流程
 */
async function interactiveConpty(bin?: string, scenario: "host" | "review" = "host"): Promise<void> {
	const scratch: string = await mkdtemp(join(await realpath(tmpdir()), "nano-conpty-"));
	const workspace: string = join(scratch, "workspace");
	let requests: number = 0;
	/**
	 * 记下实际模型请求以区分只读审阅和对话提交
	 * @param request 回环测试请求
	 * @param response 测试服务响应
	 */
	function countRequest(request: IncomingMessage, response: ServerResponse): void {
		requests++;
		handleRequest(request, response);
	}

	const server: Server = createServer(countRequest);
	let active: IConpty | undefined;

	try {
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		await mkdir(workspace);
		if (scenario === "review") {
			await prepareInstalledReview(workspace);
		}

		const address: ReturnType<Server["address"]> = server.address();
		const port: number | undefined = typeof address === "object" ? address?.port : undefined;
		assert.ok(port !== undefined);
		active = await startConpty(invocation(workspace, scratch, port, bin));
		const { press, waitFor, offset, output }: IConpty = active;
		await waitFor("Ask nca", 0, 20_000);
		const helpStart: number = offset();
		await press("/help\r");
		await waitFor("Shift+Enter", helpStart);
		const closeHelp: number = offset();
		await press("\u001b");
		// 等待独立 Esc 解码并完成收起，避免紧邻的普通输入被 ConPTY 合并为 Alt 按键
		await waitFor(/for shortcuts|Ctrl\+C\s*×2\s*退出/u, closeHelp);
		if (bin !== undefined) {
			const sentinel: string = join(scratch, "outside.txt");
			await writeFile(sentinel, "workspace fixture", "utf8");
			if (scenario === "review") {
				assert.ok(active.job.resizeTerminal !== undefined);
				await active.job.resizeTerminal(80, 23, AbortSignal.timeout(2_000));
			}

			const workspaceStart: number = offset();
			await press(scenario === "review" ? `${reviewPrompt}\r` : "check workspace\r");
			// ConPTY 只输出变化的单元格，开头可能与上一帧的 Working 共用字母
			await waitFor("-job-exited-0", workspaceStart);
			assert.equal(await readFile(join(workspace, "inside.txt"), "utf8"), "written in workspace");
			assert.equal(await readFile(sentinel, "utf8"), "workspace fixture");
			if (scenario === "review") {
				await installedFrame(active, workspaceStart, 80, 23, "本地说明", "/diff 改动");
				const beforeReview: number = requests;
				await verifyInstalledReview(active, workspace);
				assert.equal(requests, beforeReview);
				await exitConpty(active);
				return;
			}

			const denyStart: number = offset();
			await press("deny terminal\r");
			await waitFor("› 3. No, and tell nca", denyStart);
			await press("\r");
			await waitFor("用户未授权此次宿主操作", denyStart);
		}

		const cancelStart: number = offset();
		await press("cancel terminal\r");
		await waitFor("› 3. No, and tell nca", cancelStart);
		await press("\u001b");
		await waitFor("可以继续输入", cancelStart);
		const ctrlApproval: number = offset();
		await press("cancel terminal with ctrl\r");
		await waitFor("› 3. No, and tell nca", ctrlApproval);
		await press("\u0003");
		await waitFor("可以继续输入", ctrlApproval);
		const approvalStart: number = offset();
		await press("run terminal\r");
		await waitFor("stage3-probe-approval", approvalStart);
		await press("\u001b[C");
		await waitFor("› 1. Yes, proceed", approvalStart);
		await press("\r");
		await waitFor("F6 去交互终端", approvalStart);
		await press("\u001b[17~");
		const pidMarker: RegExp = /stage3-ready:(?<pid>\d+)/u;
		const terminalText: string = await waitFor(pidMarker);
		const pid: number = Number(pidMarker.exec(terminalText)?.groups?.["pid"]);
		assert.ok(Number.isSafeInteger(pid) && pid > 0);
		await press("terminal-input\r");
		await waitFor("pty-echo:terminal-input");
		await waitFor("pty-awaiting-key");
		const interruptStart: number = offset();
		await press("\u0003");
		await waitFor("pty-key:3", interruptStart);
		await press("\u001b[17~");
		await delay(80);
		await press("/permissions workspace\r");
		await waitFor("宿主权限已收回");
		/** 核对界面报告撤销完成后对应的宿主进程确已退出 */
		function queryPtyProcess(): void {
			process.kill(pid, 0);
		}

		assert.throws(queryPtyProcess, { code: "ESRCH" });
		await exitConpty(active);
		assert.ok(output().includes("\u001b[?1049l"));
		if (bin !== undefined) {
			const stateRoot: string = join(scratch, "profile", ".nano-cli-agent", "state");
			const ids: string[] = await readdir(stateRoot);
			assert.equal(ids.length, 1);
			const id: string | undefined = ids[0];
			assert.ok(id !== undefined);
			active = await startConpty(invocation(workspace, scratch, port, bin, "resume", id));
			await active.waitFor("Ask nca", 0, 20_000);
			await active.press("/status\r");
			await active.waitFor(id);
			await exitConpty(active);
			assert.deepEqual(await readdir(stateRoot), ids);
		}
	} finally {
		try {
			await active?.job.stop();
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

/**
 * 安装场景是发布检查，缺少前置条件应失败
 * @param scenario 本次验收的独立终端流程
 */
async function interactiveInstalledConpty(scenario: "host" | "review"): Promise<void> {
	assert.ok(hasConpty, "安装包 E2E 需要 Windows x64 和测试启动器");
	assert.ok(installedBin !== undefined && installedBin.endsWith(".cmd"), "需要安装生成的 nano-cli-agent.cmd");
	await interactiveConpty(await realpath(installedBin), scenario);
}

/**
 * 等待匹配的完整轮次落盘，避免依赖终端重复绘制常驻页脚
 * @param stateRoot 夹具独占的状态目录
 * @param response 本轮 SSE 终态的唯一正文
 */
async function waitForCompletedTurn(stateRoot: string, response: string): Promise<void> {
	const [id]: string[] = await readdir(stateRoot);
	assert.ok(id !== undefined);
	const path: string = join(stateRoot, id, "events.jsonl");
	const signal: AbortSignal = AbortSignal.timeout(7_000);
	for (;;) {
		const log: string = await readFile(path, "utf8");
		const intact: string[] = log.slice(0, log.lastIndexOf("\n")).split("\n");
		const last: string | undefined = intact.at(-1);
		if (last !== undefined && last !== "") {
			const { data }: ISessionEvent = parseSessionEvent(last);
			if (data.type === "turn.finished" && data.status === "completed" && data.text === response) {
				return;
			}
		}

		await delay(30, undefined, { signal });
	}
}

/** 通过真实 ConPTY 验证取消窗口、草稿保留及两次独立按键退出 */
async function keyboardConpty(): Promise<void> {
	const scratch: string = await mkdtemp(join(await realpath(tmpdir()), "nano-keys-conpty-"));
	const workspace: string = join(scratch, "workspace");
	const stateRoot: string = join(scratch, "profile", ".nano-cli-agent", "state");
	const requests: string[] = [];

	/**
	 * 保留前两轮流，第三轮仅在收到原样保留的草稿后答复
	 * @param request 回环网关实际收到的请求
	 * @param response 供 SDK 读取的响应流
	 */
	async function respond(request: IncomingMessage, response: ServerResponse): Promise<void> {
		const last: IChatMessage | undefined = (await readChat(request)).messages.at(-1);
		const prompt: string = last?.content ?? "";
		requests.push(prompt);
		if (prompt === "keyboard-escape-probe" || prompt === "keyboard-ctrl-probe") {
			sendChat(response, { role: "assistant", content: `${prompt}-streaming` });
		} else {
			sendChat(response, { role: "assistant", content: "retained-draft-received" }, true);
		}
	}

	/**
	 * 网关无法读取请求时主动结束连接
	 * @param request 回环网关实际收到的请求
	 * @param response 请求对应的响应流
	 */
	function handle(request: IncomingMessage, response: ServerResponse): void {
		/** 结束无效的夹具请求 */
		function fail(): void {
			response.destroy();
		}

		void respond(request, response).catch(fail);
	}

	const server: Server = createServer(handle);
	let active: IConpty | undefined;
	try {
		await mkdir(workspace);
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		const address: ReturnType<Server["address"]> = server.address();
		const port: number | undefined = typeof address === "object" ? address?.port : undefined;
		assert.ok(port !== undefined);
		active = await startConpty(invocation(workspace, scratch, port));
		await active.waitFor("Ask nca", 0, 20_000);
		await active.press("keyboard-escape-probe\r");
		await active.waitFor("keyboard-escape-probe-streaming");

		const firstEscape: number = active.offset();
		await active.press("\u001b");
		await active.waitFor(/再按 Esc\s*中断/u, firstEscape);
		await delay(560);
		assert.doesNotMatch(stripVTControlCharacters(active.output().slice(firstEscape)), /可以继续输入/u);

		// 等待首次窗口失效后再按 Esc，只应重新显示提示
		const rearmed: number = active.offset();
		await active.press("\u001b");
		await active.waitFor(/再按 Esc\s*中断/u, rearmed);
		await active.press("\u001b");
		await active.waitFor("可以继续输入", rearmed);

		await active.press("keyboard-ctrl-probe\r");
		await active.waitFor("keyboard-ctrl-probe-streaming");
		const draftStart: number = active.offset();
		await active.press("keyboard-retained-draft");
		await active.waitFor("keyboard-retained-draft", draftStart);
		const cancel: number = active.offset();
		await active.press("\u0003");
		await active.waitFor("可以继续输入", cancel);
		const sendDraft: number = active.offset();
		await active.press("\r");
		await active.waitFor("retained-draft-received", sendDraft);
		await waitForCompletedTurn(stateRoot, "retained-draft-received");
		assert.deepEqual(requests, ["keyboard-escape-probe", "keyboard-ctrl-probe", "keyboard-retained-draft"]);

		// Kitty CSI-u 显式区分 Ctrl+C 的按下、重复和释放，重复不能消费确认
		const exitArmed: number = active.offset();
		await active.press("\u001b[99;5:1u");
		await active.waitFor(/再按 Ctrl\+C\s*退出/u, exitArmed);
		await active.press("\u001b[99;5:2u");
		assert.equal(await Promise.race([active.job.exited, delay(120)]), undefined);
		await active.press("\u001b[99;5:3u\u001b[99;5:1u");
		const exited: TBackendExit | undefined =
			await Promise.race([active.job.exited, delay(6_000, undefined, { ref: false })]);
		assert.deepEqual(exited, { status: "exited", exitCode: 0 });
	} finally {
		try {
			await active?.job.stop();
		} finally {
			server.closeAllConnections();
			server.close();
			if (await realpath(scratch) === scratch) {
				await rm(scratch, { recursive: true, force: true, maxRetries: 3 });
			}
		}
	}
}

/** 验证从 Git 子目录启动时状态面板和回环网关使用同一份根级规则 */
async function projectRulesConpty(): Promise<void> {
	const scratch: string = await mkdtemp(join(await realpath(tmpdir()), "nca-rules-"));
	const repository: string = join(scratch, "checkout");
	const workspace: string = join(repository, "execution-child");
	const stateRoot: string = join(scratch, ".nano-cli-agent", "state");
	const branch: string = "conpty-welcome-branch";
	const rulesPath: string = join(repository, "AGENTS.md");
	const rootMarker: string = "从工作树根加载的规则 NCA-M1A";
	const updatedMarker: string = "下一轮自动加载的新规则 NCA-UPDATED";
	const childMarker: string = "忽略子目录的规则 NCA-CHILD";
	const requests: IChatBody[] = [];

	/**
	 * 仅捕获角色和内容，结束真实 CLI 发出的 Chat Completions 请求
	 * @param request 本地网关请求
	 * @param response 提供确定性答复的 SSE 响应
	 */
	async function respond(request: IncomingMessage, response: ServerResponse): Promise<void> {
		requests.push(await readChat(request));
		sendChat(response, { role: "assistant", content: `NCA-RULES-RESPONSE-${String(requests.length)}` }, true);
	}

	/**
	 * 在回环请求解析失败时结束连接
	 * @param request 本地网关请求
	 * @param response 对应的 SSE 响应
	 */
	function handle(request: IncomingMessage, response: ServerResponse): void {
		/** 终止无法完成的响应 */
		function fail(): void {
			response.destroy();
		}

		void respond(request, response).catch(fail);
	}

	const server: Server = createServer(handle);
	let active: IConpty | undefined;
	try {
		await mkdir(workspace, { recursive: true });
		execFileSync("git", ["init", "--quiet", "--initial-branch", branch], {
			cwd: repository, stdio: "ignore", windowsHide: true,
		});
		await Promise.all([
			writeFile(rulesPath, `${rootMarker}\n`, "utf8"),
			writeFile(join(workspace, "AGENTS.md"), `${childMarker}\n`, "utf8"),
		]);

		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		const address: ReturnType<Server["address"]> = server.address();
		const port: number | undefined = typeof address === "object" ? address?.port : undefined;
		assert.ok(port !== undefined);
		const launch: IWindowsInvocation = invocation(workspace, scratch, port);
		// 让欢迎页使用真实的主目录缩写，状态面板仍核对完整执行目录
		writeFixtureSettings(scratch, port);
		active = await startConpty({ ...launch, env: { ...launch.env, USERPROFILE: scratch } });
		await active.waitFor("Ask nca", 0, 20_000);
		await active.waitFor("Nano CLI Agent");

		// 保证启动状态和规则路径均能完整输出，避免把软换行当成路径不匹配
		assert.ok(active.job.resizeTerminal !== undefined);
		await active.job.resizeTerminal(Math.max(140, workspace.length + 65), 32, AbortSignal.timeout(2_000));
		await active.waitFor("Command-line Interface");
		await active.waitFor(fixtureModel);
		await active.waitFor(join("~", relative(scratch, workspace)));
		await active.waitFor(branch);
		const statusStart: number = active.offset();
		await active.press("/status\r");
		await active.waitFor("Session status", statusStart);
		await active.waitFor(workspace, statusStart);
		await active.waitFor(rulesPath, statusStart);
		assert.equal(requests.length, 0);

		const closeStatus: number = active.offset();
		await active.press("\u001b");
		await active.waitFor(/for shortcuts|Ctrl\+C\s*×2\s*退出/u, closeStatus);
		const requestStart: number = active.offset();
		await active.press("m1a-rules-check\r");
		await active.waitFor("NCA-RULES-RESPONSE-1", requestStart);
		await waitForCompletedTurn(stateRoot, "NCA-RULES-RESPONSE-1");
		assert.equal(requests.length, 1);
		const messages: IChatMessage[] = requests[0]?.messages ?? [];
		assert.equal(messages.at(-1)?.content, "m1a-rules-check");
		assert.equal(messages[0]?.role, "system");
		assert.equal(messages[0].content?.includes(rootMarker), true);
		assert.ok(!JSON.stringify(messages).includes(childMarker));

		// 在同一进程内修改文件，确保下一轮重新读取规则而非沿用上一轮的内容
		await writeFile(rulesPath, `${updatedMarker}\n`, "utf8");
		const followupStart: number = active.offset();
		await active.press("m1a-rules-refresh\r");
		await active.waitFor("NCA-RULES-RESPONSE-2", followupStart);
		await waitForCompletedTurn(stateRoot, "NCA-RULES-RESPONSE-2");
		assert.equal(requests.length, 2);
		const followup: IChatMessage[] = requests[1]?.messages ?? [];
		assert.equal(followup.at(-1)?.content, "m1a-rules-refresh");
		assert.equal(followup[0]?.role, "system");
		assert.equal(followup[0].content?.includes(updatedMarker), true);
		const payload: string = JSON.stringify(followup);
		assert.ok(!payload.includes(rootMarker));
		assert.ok(!payload.includes(childMarker));
		await exitConpty(active);
	} finally {
		try {
			await active?.job.stop();
		} finally {
			server.closeAllConnections();
			server.close();
			if (await realpath(scratch) === scratch) {
				await rm(scratch, { recursive: true, force: true, maxRetries: 3 });
			}
		}
	}
}

type TSelfDevelopmentCase = "complete" | "before-write" | "before-result" | "after-result";

const initialPermissions: string = [
	"module.exports = (arg, scope) => arg === 'workspace' ? 'workspace' : 'usage';",
	"",
].join("\n");
const editedPermissions: string = [
	"/** Return the visible scope or process an explicit workspace request. */",
	"module.exports = (arg, scope) => arg === undefined ? scope : (arg === 'workspace' ? 'workspace' : 'usage');",
	"",
].join("\n");
const verificationSource: string = [
	"const assert = require('node:assert/strict');",
	"const permissions = require('./permissions.cjs');",
	"assert.equal(permissions(undefined, 'host'), 'host');",
	"assert.equal(permissions('workspace', 'host'), 'workspace');",
	"",
].join("\n");

/**
 * 等待首条输入开始后创建唯一会话，允许目录晚于终端输入出现
 * @param directory 夹具独占的状态目录
 */
async function waitForFirstSession(directory: string): Promise<string> {
	const signal: AbortSignal = AbortSignal.timeout(8_000);
	let ids: string[] = [];
	while (ids.length === 0) {
		if (existsSync(directory)) {
			ids = await readdir(directory);
		}

		if (ids.length === 0) {
			await delay(30, undefined, { signal });
		}
	}

	assert.equal(ids.length, 1);
	const id: string | undefined = ids[0];
	assert.ok(id !== undefined);
	return id;
}

/**
 * 读取一次完整进程结束后留下的 JSONL 事实
 * @param directory 夹具独占的状态目录
 * @param sessionId 首次启动创建的会话编号
 */
async function readFixtureEvents(directory: string, sessionId: string): Promise<ISessionEvent[]> {
	const text: string = await readFile(join(directory, sessionId, "events.jsonl"), "utf8");
	return text.trimEnd().split("\n").map(parseSessionEvent);
}

/**
 * 核对 SDK 恢复后的用户内容、助手调用、匹配结果和最终答复
 * @param messages 网关实际收到的继续对话请求
 */
function assertCompletedHistory(messages: readonly IChatMessage[]): void {
	const [, user, assistant, tool, final]: readonly IChatMessage[] = messages;
	assert.equal(user?.role, "user");
	assert.equal(user.content, "m0-edit");
	assert.equal(assistant?.role, "assistant");
	assert.equal(assistant.tool_calls?.[0]?.function.name, "execCommand");
	assert.equal(assistant.tool_calls[0].id, "m0-apply");
	assert.equal(tool?.role, "tool");
	assert.equal(tool.tool_call_id, "m0-apply");
	const result: TExecutionResult = JSON.parse(tool.content ?? "null") as TExecutionResult;
	assert.equal(result.status, "exited");
	assert.equal(result.exitCode, 0);
	assert.equal(final?.role, "assistant");
	assert.equal(final.content, "m0-edit-and-test-completed");
}

/**
 * 在真实 ConPTY 上重现写入和模型请求终态之间的时间窗口
 * @param scenario 决定保留最终答复、在实际写入或结果前终止，或在结果后断开连接
 */
async function selfDevelopmentBaseline(scenario: TSelfDevelopmentCase): Promise<void> {
	const scratch: string = await mkdtemp(join(await realpath(tmpdir()), "nano-m0-conpty-"));
	const workspace: string = join(scratch, "workspace");
	const sourcePath: string = join(workspace, "permissions.cjs");
	const receipt: string = join(workspace, "runs.txt");
	const stateRoot: string = join(scratch, "profile", ".nano-cli-agent", "state");
	const killed: boolean = scenario === "before-write" || scenario === "before-result";
	const probes: Map<string, readonly IChatMessage[]> = new Map<string, readonly IChatMessage[]>();
	let calls: number = 0;
	let receivedResult: TExecutionResult | undefined;
	let failure: unknown;

	/**
	 * 按用户输入及已到达的工具结果推进固定脚本
	 * @param request 当前模型请求
	 * @param response 当前 SSE 响应
	 */
	async function respond(request: IncomingMessage, response: ServerResponse): Promise<void> {
		const { messages }: IChatBody = await readChat(request);
		const last: IChatMessage | undefined = messages.at(-1);
		const probe: string | undefined = last?.role === "user" ? last.content?.split("\n").at(-1) : undefined;
		if (probe === "m0-check" || probe === "m1b-resume-check" || probe === "m1b-fresh-check") {
			assert.equal(probes.has(probe), false);
			probes.set(probe, messages);
			// 使用与 Working 无共用单元格的大写标记，便于从 ConPTY 增量输出中识别
			sendChat(response, { role: "assistant", content: `${probe.toUpperCase()}-REPLIED` }, true);
			return;
		}

		if (last?.role === "tool") {
			receivedResult = JSON.parse(last.content ?? "null") as TExecutionResult;
			if (scenario === "after-result") {
				// 回环服务已收到真实工具结果，断开发生在生成用户可见答复之前
				/** SSE 已送到 SDK 后关闭连接，避免将断开当成可重试的连接建立失败 */
				function drop(): void {
					response.destroy();
				}

				response.writeHead(200, { "Content-Type": "text/event-stream" });
				response.write(": tool result received\n\n", drop);
				return;
			}

			sendChat(response, { role: "assistant", content: "m0-edit-and-test-completed" }, true);
			return;
		}

		assert.equal(last?.content, "m0-edit");
		calls++;
		const command: string = [
			...(scenario === "before-write" ? ["Start-Sleep -Seconds 30"] : []),
			`[IO.File]::WriteAllText((Join-Path $PWD 'permissions.cjs'), '${
				editedPermissions.replaceAll("'", "''")
			}')`,
			"[IO.File]::AppendAllText((Join-Path $PWD 'runs.txt'), \"write`n\")",
			scenario === "before-result" ? "Start-Sleep -Seconds 30" : "node permissions.test.cjs",
		].join("; ");
		sendChat(response, {
			role: "assistant",
			tool_calls: [{
				index: 0, id: "m0-apply", type: "function",
				function: {
					name: "execCommand",
					arguments: JSON.stringify({
						command, description: "M0 写入权限示例并验证", timeoutMs: 35_000, yieldTimeMs: 10_000,
					}),
				},
			}],
		}, false);
	}

	/**
	 * 将网关脚本错误交回测试线程
	 * @param request 本次模型请求
	 * @param response 用于结束挂起连接的响应
	 */
	function handle(request: IncomingMessage, response: ServerResponse): void {
		/**
		 * 保存首个响应错误并结束连接
		 * @param error 回环网关内的测试异常
		 */
		function fail(error: unknown): void {
			failure ??= error;
			response.destroy();
		}

		void respond(request, response).catch(fail);
	}

	const server: Server = createServer(handle);
	let active: IConpty | undefined;
	try {
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		const address: ReturnType<Server["address"]> = server.address();
		const port: number | undefined = typeof address === "object" ? address?.port : undefined;
		assert.ok(port !== undefined);
		await mkdir(workspace);
		await writeFile(sourcePath, initialPermissions, "utf8");
		await writeFile(join(workspace, "permissions.test.cjs"), verificationSource, "utf8");
		const launch: IWindowsInvocation = invocation(workspace, scratch, port);
		active = await startConpty(launch);
		await active.waitFor("Ask nca", 0, 20_000);
		assert.equal(existsSync(stateRoot), false);
		await active.press("m0-edit\r");
		const id: string = await waitForFirstSession(stateRoot);

		if (killed) {
			const signal: AbortSignal = AbortSignal.timeout(8_000);
			if (scenario === "before-write") {
				const path: string = join(stateRoot, id, "events.jsonl");
				// 确认完整的进程启动记录已落盘，但命令仍在首次写入前等待
				while (!existsSync(path) || !/"type":"operation\.finished"[^\n]+\n/u.test(await readFile(path, "utf8"))) {
					await delay(30, undefined, { signal });
				}

				assert.equal(existsSync(receipt), false);
				assert.equal(await readFile(sourcePath, "utf8"), initialPermissions);
			} else {
				while (!existsSync(receipt) || await readFile(receipt, "utf8") !== "write\n") {
					await delay(30, undefined, { signal });
				}

				// 从磁盘确认写入已发生，确保终止点在工具首份结果之前
				assert.equal(await readFile(sourcePath, "utf8"), editedPermissions);
			}

			assert.equal(receivedResult, undefined);
			// Native launcher 使用 TerminateJobObject 强制终止整棵进程树并返回非零退出码
			await active.job.stop();
			assert.deepEqual(await active.job.exited, { status: "exited", exitCode: 1 });
		} else {
			await active.waitFor(scenario === "complete" ? "m0-edit-and-test-completed" : /模型请求失败|网关请求失败/u);
			assert.equal(receivedResult?.status, "exited");
			assert.equal(receivedResult.exitCode, 0, JSON.stringify(receivedResult.output.chunks));
			if (scenario === "complete") {
				await active.press("m0-check\r");
				await active.waitFor("M0-CHECK-REPLIED");
				assertCompletedHistory(probes.get("m0-check") ?? []);
			}

			await exitConpty(active);
		}

		const persisted: ISessionEvent[] = await readFixtureEvents(stateRoot, id);
		const [created, turn, proposal, intent, started, settlement, finish]: readonly ISessionEvent[] = persisted;
		assert.equal(created?.data.type, "session.created");
		assert.equal(created.sessionId, id);
		assert.equal(turn?.data.type, "turn.started");
		assert.equal(turn.data.prompt, "m0-edit");
		assert.equal(proposal?.data.type, "tool.started");
		assert.equal(proposal.data.tool, "execCommand");
		assert.equal(intent?.data.type, "operation.started");
		assert.deepEqual(intent.data.call, proposal.data.call);
		assert.equal(intent.data.target.tool, "execCommand");
		assert.equal(intent.data.turnId, turn.data.turnId);
		if (killed) {
			assert.ok(started === undefined || started.data.type === "operation.finished");
			assert.equal(settlement, undefined);
			assert.equal(finish, undefined);
		} else {
			assert.equal(started?.data.type, "operation.finished");
			assert.equal(started.data.operationId, intent.data.operationId);
			assert.equal(settlement?.data.type, "job.finished");
			assert.equal(settlement.data.operationId, intent.data.operationId);
			assert.equal(settlement.data.result.exitCode, 0);
			assert.equal(finish?.data.type, "turn.finished");
			assert.equal(finish.data.status, scenario === "complete" ? "completed" : "failed");
		}

		active = await startConpty(invocation(workspace, scratch, port, undefined, "resume", id));
		await active.waitFor("Ask nca", 0, 20_000);
		await active.waitFor("m0-edit");
		await active.waitFor(killed ? /运行 [^\n]+ · 待核实/u : /运行 [^\n]+ · 退出 0/u);
		const statusStart: number = active.offset();
		await active.press("/status\r");
		await active.waitFor("Session status", statusStart);
		// 终端可复用会话 ID 开头已有的字符，完整 ID 已由恢复的事件日志验证
		await active.waitFor(id.slice(-12), statusStart);
		const closeStatus: number = active.offset();
		await active.press("\u001b");
		// 已恢复会话的命令结算或中断提示会占用快捷键提示所在位置
		await active.waitFor(/Ask nca|命令结算|恢复未完成轮次|for shortcuts/u, closeStatus);
		assert.equal(calls, 1);
		assert.equal(probes.has("m1b-resume-check"), false);

		await active.press("m1b-resume-check\r");
		await active.waitFor("M1B-RESUME-CHECK-REPLIED");
		const resumed: readonly IChatMessage[] = probes.get("m1b-resume-check") ?? [];
		if (scenario === "complete") {
			assertCompletedHistory(resumed);
			assert.equal(resumed.at(-1)?.content, "m1b-resume-check");
			const newStart: number = active.offset();
			await active.press("/new\r");
			await active.waitFor(/Ctrl\+C\s*×2\s*退出/u, newStart);
			assert.deepEqual(await readdir(stateRoot), [id]);
		} else {
			assert.equal(resumed.length, 2);
			const recovered: string = resumed.at(-1)?.content ?? "";
			assert.match(recovered, /上次未完成的用户请求：m0-edit/u);
			assert.match(recovered, /execCommand/u);
			assert.match(recovered, killed ? /待核实，缺少最终结果/u : /"exitCode":0/u);
			assert.match(recovered, /当前用户输入：\nm1b-resume-check$/u);
		}

		await exitConpty(active);
		assert.deepEqual(await readdir(stateRoot), [id]);
		if (scenario === "complete") {
			active = await startConpty(invocation(workspace, scratch, port, undefined, "resume"));
			await active.waitFor("恢复当前目录的会话", 0, 20_000);
			await active.waitFor("m0-edit");
			assert.deepEqual(await readdir(stateRoot), [id]);
			const pickerStart: number = active.offset();
			await active.press("\u001b");
			await active.waitFor("Ask nca", pickerStart);
			await active.press("m1b-fresh-check\r");
			await active.waitFor("M1B-FRESH-CHECK-REPLIED");
			const fresh: readonly IChatMessage[] = probes.get("m1b-fresh-check") ?? [];
			assert.deepEqual(fresh.slice(1), [{ role: "user", content: "m1b-fresh-check" }]);
			assert.equal((await readdir(stateRoot)).length, 2);
			await exitConpty(active);
		}

		assert.equal(calls, 1);
		if (scenario === "before-write") {
			assert.equal(existsSync(receipt), false);
			assert.equal(await readFile(sourcePath, "utf8"), initialPermissions);
		} else {
			assert.equal(await readFile(receipt, "utf8"), "write\n");
			assert.equal(await readFile(sourcePath, "utf8"), editedPermissions);
		}
	} catch (error) {
		if (failure !== undefined) {
			throw new AggregateError([error, failure], "回环网关执行 M0 脚本失败", { cause: error });
		}

		throw error;
	} finally {
		try {
			await active?.job.stop();
		} finally {
			server.closeAllConnections();
			server.close();
			if (await realpath(scratch) === scratch) {
				await rm(scratch, { recursive: true, force: true, maxRetries: 3 });
			}
		}
	}
}

/** 在真实终端中恢复待答卡，修订并批准当前 Plan，再拒绝实施轮的宿主操作 */
async function planConpty(): Promise<void> {
	const scratch: string = await mkdtemp(join(await realpath(tmpdir()), "nano-m3-conpty-"));
	const workspace: string = join(scratch, "workspace");
	const stateRoot: string = join(scratch, "profile", ".nano-cli-agent", "state");
	const requests: IChatBody[] = [];
	let failure: unknown;
	/**
	 * 向 SDK 返回一条带稳定 ID 的规划或宿主工具调用
	 * @param response 回环网关当前的 SSE 响应
	 * @param id 用于核对恢复后调用和结果配对的编号
	 * @param name 将由本轮模式校验的工具名
	 * @param input 工具的实际调用参数
	 */
	function callTool(response: ServerResponse, id: string, name: string, input: object): void {
		sendChat(response, { role: "assistant", tool_calls: [{
			index: 0, id, type: "function", function: { name, arguments: JSON.stringify(input) },
		}] }, false);
	}

	/**
	 * 校验恢复阶段给模型的消息，并按用户操作返回对应的计划版本
	 * @param request 回环网关接到的请求
	 * @param response 提供模型结果的流
	 */
	async function respond(request: IncomingMessage, response: ServerResponse): Promise<void> {
		const data: IChatBody = await readChat(request);
		requests.push(data);
		const last: IChatMessage | undefined = data.messages.at(-1);
		if (last?.content === "m3-plan") {
			callTool(response, "m3-ask", "askUser", { prompt: "m3-question-marker", options: ["m3-alpha", "m3-beta"] });
		} else if (last?.content === "m3-beta") {
			assert.equal(data.messages.at(-2)?.tool_call_id, "m3-ask");
			assert.equal(data.messages.at(-3)?.tool_calls?.[0]?.id, "m3-ask");
			callTool(response, "m3-propose1", "proposePlan", {
				goal: "m3-plan-first", steps: ["prepare changes"], acceptance: ["run checks"],
			});
		} else if (last?.content === "m3-revise") {
			callTool(response, "m3-propose2", "proposePlan", {
				goal: "m3-plan-revised", steps: ["prepare changes"], acceptance: ["verify before finishing"],
			});
		} else if (last?.role === "user" && last.content?.includes("当前用户输入：\n实施已批准的计划 v2") === true) {
			assert.match(last.content, /^计划 v2 · 已完成 0\/1/u);
			assert.match(last.content, /m3-plan-revised/u);
			callTool(response, "m3-host", "execCommand", {
				command: "Write-Output 'fixture should remain denied'", description: "m3-host-approval",
				inputMode: "pty", hostReason: "需要验证当前审批入口",
			});
		} else if (last?.tool_call_id === "m3-host") {
			assert.match(last.content ?? "", /denied/u);
			sendChat(response, { role: "assistant", content: "m3-implementation-denied" }, true);
		} else {
			assert.fail(`M3 收到未预期的请求：${JSON.stringify(last)}`);
		}
	}

	/**
	 * 在模型夹具失败时保留原始异常，便于定位终端超时
	 * @param request 当前网关请求
	 * @param response 异常时终止的响应
	 */
	function handle(request: IncomingMessage, response: ServerResponse): void {
		/**
		 * 保留第一条能解释网关中断的错误
		 * @param error 夹具断言或请求处理异常
		 */
		function fail(error: unknown): void {
			failure ??= error;
			response.destroy();
		}

		void respond(request, response).catch(fail);
	}

	const server: Server = createServer(handle);
	let active: IConpty | undefined;
	try {
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		const address: ReturnType<Server["address"]> = server.address();
		const port: number | undefined = typeof address === "object" ? address?.port : undefined;
		assert.ok(port !== undefined);
		await mkdir(workspace);
		active = await startConpty(invocation(workspace, scratch, port));
		await active.waitFor("Ask nca", 0, 20_000);
		await active.press("/plan\r");
		await active.waitFor("输入规划目标");
		await active.press("m3-plan\r");
		await active.waitFor("m3-question-marker");
		const id: string = await waitForFirstSession(stateRoot);
		const questionEvent: ISessionEvent["data"] | undefined = (await readFixtureEvents(stateRoot, id)).at(-1)?.data;
		assert.ok(questionEvent?.type === "turn.finished" && questionEvent.plan?.question !== undefined);
		const questionId: string = questionEvent.plan.question.id;
		assert.equal(existsSync(join(workspace, ".nano-cli-agent-history.jsonl")), false);
		assert.equal(requests.length, 1);
		const dismissStart: number = active.offset();
		await active.press("\u001b");
		await active.waitFor("返回提问或计划", dismissStart);
		await exitConpty(active);

		active = await startConpty(invocation(workspace, scratch, port, undefined, "resume", id));
		await active.waitFor("m3-question-marker", 0, 20_000);
		await active.waitFor("PgUp/PgDn 正文");
		assert.equal(requests.length, 1);
		const questionSelection: number = active.offset();
		await active.press("\u001b[B");
		// 差分渲染只更新选中标记，答案由随后收到的模型请求核对
		await active.waitFor("›", questionSelection);
		await active.press("\r");
		await active.waitFor("m3-plan-first");
		await active.press("\r");
		const logPath: string = join(stateRoot, id, "events.jsonl");
		const revisionSignal: AbortSignal = AbortSignal.timeout(7_000);
		while (!/"type":"plan\.changed","plan":\{"active":true,"revision":1\}/u.test(await readFile(logPath, "utf8"))) {
			await delay(30, undefined, { signal: revisionSignal });
		}

		await active.press("m3-revise\r");
		await active.waitFor("m3-plan-revised");
		const approvalSelection: number = active.offset();
		await active.press("\u001b[B");
		await active.waitFor("›", approvalSelection);
		await active.press("\r");
		await active.waitFor("› 3. No, and tell nca");
		const implementationStart: number = active.offset();
		await active.press("\r");
		// ConPTY 的差分帧可复用屏幕上的部分字符，完整答复由落盘事件核对
		await active.waitFor("m3-implementation-", implementationStart);
		await waitForCompletedTurn(stateRoot, "m3-implementation-denied");
		await exitConpty(active);

		const events: readonly ISessionEvent[] = await readFixtureEvents(stateRoot, id);
		const answers: string[] = [];
		const approved: number[] = [];
		for (const { data } of events) {
			if (data.type === "plan.changed" && data.plan.answer !== undefined) {
				answers.push(data.plan.answer.questionId);
			} else if (data.type === "turn.started" && data.approvedPlan !== undefined) {
				approved.push(data.approvedPlan.version);
			}
		}

		assert.deepEqual(answers, [questionId]);
		assert.deepEqual(approved, [2]);
		assert.equal(requests.length, 5);
	} catch (error) {
		if (failure !== undefined) {
			throw new AggregateError([error, failure], "回环网关执行 M3 脚本失败", { cause: error });
		}

		throw error;
	} finally {
		try {
			await active?.job.stop();
		} finally {
			server.closeAllConnections();
			server.close();
			if (await realpath(scratch) === scratch) {
				await rm(scratch, { recursive: true, force: true, maxRetries: 3 });
			}
		}
	}
}

if (installedBin === undefined) {
	void test("OpenTUI 在真实 ConPTY 上取消、批准、输入并撤销宿主作业",
		{ skip: !hasConpty }, interactiveSourceConpty);
	const fixtureOptions: { skip: boolean; timeout: number } = { skip: !hasConpty, timeout: 65_000 };
	void test("OpenTUI 在真实 ConPTY 上区分双 Esc、Ctrl+C 取消保留草稿与重复退出键",
		fixtureOptions, keyboardConpty);
	void test("M1a ConPTY 从 Git 子目录显示启动信息并逐轮加载根级 AGENTS.md",
		fixtureOptions, projectRulesConpty);
	void test("M1b ConPTY 恢复成功轮次的工具配对，重启列表跳过空会话",
		fixtureOptions, selfDevelopmentBaseline.bind(undefined, "complete"));
	void test("M1b ConPTY 在首次写入前强制终止，resume 不执行旧命令",
		fixtureOptions, selfDevelopmentBaseline.bind(undefined, "before-write"));
	void test("M1b ConPTY 写入后强制终止，续接时只核对未结算操作",
		fixtureOptions, selfDevelopmentBaseline.bind(undefined, "before-result"));
	void test("M1b ConPTY 在工具结果后断开网关，续接保留已确认的退出码",
		fixtureOptions, selfDevelopmentBaseline.bind(undefined, "after-result"));
	void test("M3 ConPTY 恢复 askUser 并修订和批准 Plan，拒绝实施轮的宿主操作", fixtureOptions, planConpty);
} else {
	void test("Windows 安装命令验证 workspace 边界、宿主审批与 ConPTY 回收",
		{ timeout: 60_000 }, interactiveInstalledConpty.bind(undefined, "host"));
	void test("Windows 安装命令在 ConPTY 内预览 Markdown、查找、审阅 Git 差异、回填批注与重跑验证",
		{ timeout: 60_000 }, interactiveInstalledConpty.bind(undefined, "review"));
}
