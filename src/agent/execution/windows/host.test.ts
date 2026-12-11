import assert from "node:assert/strict";
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

import type { IRunningProcess, TBackendStart, TOutputChannel } from "../types.js";
import { startWindowsHost } from "./host.js";
import type { IWindowsInvocation } from "./invocation.js";

const launcher: string = fileURLToPath(new URL("../../../../dist/native/nano-windows-launcher.exe", import.meta.url));
const windowsOnly: boolean = process.platform !== "win32" || process.arch !== "x64" || !existsSync(launcher);

const childScript: string = [
	"if (process.env.NANO_WINDOWS_LAUNCHER_HANDSHAKE) throw new Error('launcher handshake leaked');",
	"const { spawn } = require('node:child_process');",
	"const leaf = spawn(process.execPath, ['-e', 'setInterval(() => {}, 250)'],",
	"    { detached: true, stdio: 'ignore', windowsHide: true });",
	"leaf.unref();",
	"console.log('job pids=' + JSON.stringify({ launcher: process.ppid, root: process.pid, leaf: leaf.pid }));",
	"process.stdin.setEncoding('utf8');",
	"process.stdin.on('data', (value) => { console.log('echo=' + value); console.error('独立标准错误'); });",
	"process.stdin.on('end', () => { process.exitCode = 23; });",
	"process.stdin.resume();",
].join("\n");

interface IFixturePids {
	/** 拥有原生 Job 的启动器 */
	launcher: number;
	/** Win32 为本次命令启动的直接目标 */
	root: number;
	/** 测试中使用 detached 创建的后代 */
	leaf: number;
}

class CapturedOutput {
	/** Windows 管道 stdout 的捕获内容 */
	public stdout: string = "";
	/** Windows 管道 stderr 的捕获内容 */
	public stderr: string = "";
	/** ConPTY 合流的捕获内容 */
	public terminal: string = "";

	/**
	 * 记录测试范围内的真实输出
	 * @param channel 原始输出通道
	 * @param bytes 标准流新收到的字节
	 */
	public append(channel: TOutputChannel, bytes: Uint8Array): void {
		this[channel] += Buffer.from(bytes).toString("utf8");
	}
}

/**
 * 创建含空格的本地夹具目录，退出时只清理本次创建的目录
 * @param context 用于登记独立清理的测试
 */
async function temporaryDirectory(context: TestContext): Promise<string> {
	const root: string = await realpath(tmpdir());
	const directory: string = await mkdtemp(join(root, "nano host probe "));
	/** 清理本测试专用目录 */
	function cleanup(): Promise<void> {
		return rm(directory, { recursive: true, force: true, maxRetries: 5 });
	}

	context.after(cleanup);
	return directory;
}

/**
 * 创建不读取 Agent 凭据的真实宿主调用
 * @param cwd 临时 NTFS 工作目录
 * @param mode 要验证的数据通道
 * @param source Node 目标进程执行的小型夹具
 */
function invocation(cwd: string, mode: IWindowsInvocation["inputMode"], source: string): IWindowsInvocation {
	const env: Record<string, string> = {};
	for (const name of ["SystemRoot", "windir", "SystemDrive", "ComSpec", "Path", "PATHEXT", "TEMP", "TMP",
		"USERPROFILE", "APPDATA", "LOCALAPPDATA"]) {
		const value: string | undefined = process.env[name];
		if (value !== undefined) {
			env[name] = value;
		}
	}

	return { workspaceRoot: cwd, cwd, program: process.execPath, args: ["-e", source], inputMode: mode, env };
}

/**
 * 等待 job 输出中出现一个标记
 * @param output 持续收集真实管道或终端输出的对象
 * @param channel 要检查的通道
 * @param marker 必须出现的夹具文本
 */
async function waitForOutput(output: CapturedOutput, channel: TOutputChannel, marker: string): Promise<string> {
	const deadline: number = performance.now() + 8_000;
	while (!output[channel].includes(marker) && performance.now() < deadline) {
		await delay(15);
	}

	assert.ok(output[channel].includes(marker), output[channel]);
	return output[channel];
}

/**
 * 取得夹具向上一级输出的三个真实进程 ID
 * @param output 带有夹具标准输出的捕获对象
 */
async function reportedPids(output: CapturedOutput): Promise<IFixturePids> {
	const text: string = await waitForOutput(output, "stdout", "}\n");
	const match: ReturnType<RegExp["exec"]> = /job pids=(?<pids>\{[^}]+\})/u.exec(text);
	assert.ok(match?.groups);
	const pids: string | undefined = match.groups["pids"];
	assert.ok(pids !== undefined);
	return JSON.parse(pids) as IFixturePids;
}

/**
 * 判断进程是否仍存在，只将 ESRCH 识别为实际退出
 * @param pid 在本次运行期间登记的真实 PID
 */
function alive(pid: number): boolean {
	try {
		return process.kill(pid, 0);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ESRCH") {
			return false;
		}

		throw error;
	}
}

/**
 * 等待所有观测到的进程都被回收
 * @param pids 已确认属于本次运行的进程
 */
async function waitUntilGone(...pids: number[]): Promise<void> {
	for (const pid of pids) {
		const deadline: number = performance.now() + 8_000;
		while (alive(pid) && performance.now() < deadline) {
			await delay(10);
		}

		assert.equal(alive(pid), false, `PID ${String(pid)} 未回收`);
	}
}

/**
 * 使用真实普通管道启动一个受 Job 管理的目标
 * @param cwd 夹具目录
 * @param output 收集三条真实通道的对象
 */
async function openTree(cwd: string, output: CapturedOutput): Promise<IRunningProcess> {
	const result: TBackendStart = await startWindowsHost(
		invocation(cwd, "pipe", childScript), output.append.bind(output), AbortSignal.timeout(12_000),
	);
	assert.equal(result.status, "started", "message" in result ? result.message : undefined);
	return result.process;
}

/**
 * 检查正常退出也会结束使用 detached 方式启动的后代
 * @param context 清理专用目录的测试
 */
async function settleNormal(context: TestContext): Promise<void> {
	const cwd: string = await temporaryDirectory(context);
	const output: CapturedOutput = new CapturedOutput();
	const job: IRunningProcess = await openTree(cwd, output);
	try {
		const pids: IFixturePids = await reportedPids(output);
		assert.ok(alive(pids.root) && alive(pids.leaf));
		await job.writeStdin("中文输入", AbortSignal.timeout(1000));
		await waitForOutput(output, "stdout", "echo=中文输入");
		await waitForOutput(output, "stderr", "独立标准错误");
		await job.closeStdin(AbortSignal.timeout(1000));
		assert.deepEqual(await job.exited, { status: "exited", exitCode: 23 });
		await waitUntilGone(pids.root, pids.leaf, pids.launcher);
	} finally {
		await job.stop();
	}
}

/**
 * 验证控制管道回收和启动器异常退出都能结束整棵进程树
 * @param context 清理专用目录的测试
 */
async function stopAndCrash(context: TestContext): Promise<void> {
	const cwd: string = await temporaryDirectory(context);
	for (const force of [false, true]) {
		const output: CapturedOutput = new CapturedOutput();
		const job: IRunningProcess = await openTree(cwd, output);
		try {
			const pids: IFixturePids = await reportedPids(output);
			assert.ok(alive(pids.launcher) && alive(pids.root) && alive(pids.leaf));
			if (force) {
				process.kill(pids.launcher);
				assert.equal((await job.exited).status, "spawn_failed");
			} else {
				await job.stop();
				assert.deepEqual(await job.exited, { status: "exited", exitCode: 1 });
			}

			await waitUntilGone(pids.root, pids.leaf, pids.launcher);
		} finally {
			await job.stop();
		}
	}
}

/**
 * 验证 supervisor 突然退出时，Job 不依赖 Node 退出回调
 * @param context 清理专用目录的测试
 */
async function supervisorCrash(context: TestContext): Promise<void> {
	const cwd: string = await temporaryDirectory(context);
	const launch: IWindowsInvocation = invocation(cwd, "pipe", childScript);
	const url: string = new URL("./host.ts", import.meta.url).href;
	const loader: string = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
	const supervisorSource: string = [
		`import { startWindowsHost } from ${JSON.stringify(url)};`,
		`const requested = ${JSON.stringify(launch)};`,
		"const child = await startWindowsHost(requested,",
		"    (_, data) => process.stdout.write(data), new AbortController().signal);",
		"if (child.status !== 'started') throw new Error(child.message);",
		"await child.process.exited;",
	].join("\n");
	const output: CapturedOutput = new CapturedOutput();
	const supervisor: ChildProcessWithoutNullStreams = spawn(
		process.execPath, ["--import", loader, "--input-type=module", "-e", supervisorSource],
		{ cwd, env: launch.env, windowsHide: true },
	);
	supervisor.stdout.on("data", output.append.bind(output, "stdout"));
	supervisor.stderr.on("data", output.append.bind(output, "stderr"));
	try {
		const pids: IFixturePids = await reportedPids(output);
		assert.ok(alive(pids.root) && alive(pids.leaf));
		const supervisorPid: number | undefined = supervisor.pid;
		assert.ok(supervisorPid !== undefined);
		supervisor.kill();
		await waitUntilGone(supervisorPid, pids.root, pids.leaf, pids.launcher);
	} finally {
		supervisor.kill();
	}
}

/**
 * 让真实子进程写出明显超过 Windows 管道缓冲区的内容
 * @param context 清理专用目录的测试
 */
async function drainPipes(context: TestContext): Promise<void> {
	const cwd: string = await temporaryDirectory(context);
	const output: CapturedOutput = new CapturedOutput();
	const source: string = [
		"process.stdout.write(Buffer.alloc(1024 * 1024, 65));",
		"process.stderr.write(Buffer.alloc(1024 * 1024, 66));",
		"process.exitCode = 19;",
	].join("\n");
	const result: TBackendStart = await startWindowsHost(
		invocation(cwd, "none", source), output.append.bind(output), AbortSignal.timeout(12_000),
	);
	assert.equal(result.status, "started", "message" in result ? result.message : undefined);
	try {
		assert.deepEqual(await result.process.exited, { status: "exited", exitCode: 19 });
		assert.equal(output.stdout.length, 1024 * 1024);
		assert.equal(output.stderr.length, 1024 * 1024);
		assert.match(output.stdout, /^A+$/u);
		assert.match(output.stderr, /^B+$/u);
	} finally {
		await result.process.stop();
	}
}

/**
 * 验证 ConPTY 的真实终端输入、外层回收及正常退出码
 * @param context 清理专用目录的测试
 */
async function interactWithPty(context: TestContext): Promise<void> {
	const cwd: string = await temporaryDirectory(context);
	const output: CapturedOutput = new CapturedOutput();
	const source: string = [
		"if (process.env.NANO_WINDOWS_LAUNCHER_HANDSHAKE) throw new Error('launcher handshake leaked');",
		"process.stdin.setRawMode(true);",
		"console.log('pty-ready=' + String(process.stdout.isTTY));",
		"process.stdin.once('data', (value) => {",
		"    console.log('pty-input=' + value.toString());",
		"    console.log('pty-size=' + process.stdout.getWindowSize().join('x'));",
		"    process.stdin.pause();",
		"    process.exitCode = 17;",
		"});",
	].join("\n");
	const result: TBackendStart = await startWindowsHost(
		invocation(cwd, "pty", source), output.append.bind(output), AbortSignal.timeout(15_000),
	);
	assert.equal(result.status, "started", output.stderr);
	try {
		await waitForOutput(output, "terminal", "pty-ready=true");
		assert.ok(result.process.resizeTerminal !== undefined);
		assert.ok(result.process.writeTerminal !== undefined);
		await result.process.resizeTerminal(64, 21, AbortSignal.timeout(1000));
		await result.process.writeTerminal(Uint8Array.from([0x6b]), AbortSignal.timeout(1000));
		await waitForOutput(output, "terminal", "pty-input=k");
		await waitForOutput(output, "terminal", "pty-size=64x21");
		assert.deepEqual(await result.process.exited, { status: "exited", exitCode: 17 });
	} finally {
		await result.process.stop();
	}
}

void test("Win32 Job 保留独立管道并在目标退出时回收 detached 后代", { skip: windowsOnly }, settleNormal);
void test("Win32 Job 在显式停止和 launcher 异常退出后回收进程树", { skip: windowsOnly }, stopAndCrash);
void test("Win32 Job 在 supervisor 突然退出后回收目标和后代", { skip: windowsOnly }, supervisorCrash);
void test("Win32 launcher 排空超过 Windows 管道容量的 stdout 和 stderr", { skip: windowsOnly }, drainPipes);
void test("ConPTY 经独立宿主交付终端输入输出和真实退出码", { skip: windowsOnly }, interactWithPty);
