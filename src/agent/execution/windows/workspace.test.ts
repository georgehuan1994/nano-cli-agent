import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import type { TBackendExit, TBackendStart, TOutputChannel } from "../types.js";
import { type IWindowsInvocation, windowsChildEnvironment } from "./invocation.js";
import { startWindowsWorkspace } from "./workspace.js";

interface IFixture {
	/** 临时测试目录的实际路径 */
	root: string;
	/** 只授予相应受限 token 的测试工作区 */
	workspace: string;
	/** 测试工作区内已建立的临时目录 */
	temporary: string;
	/** 位于工作区外的无价值哨兵文件 */
	sentinel: string;
}

const isWindowsX64: boolean = process.platform === "win32" && process.arch === "x64";

/** 创建不会修改现有目录 ACL 的真实 NTFS 夹具 */
async function createFixture(): Promise<IFixture> {
	const root: string = await realpath(await mkdtemp(join(tmpdir(), "nano-windows-workspace-test-")));
	const workspace: string = join(root, "work");
	const temporary: string = join(workspace, "temp");
	const sentinel: string = join(root, "sentinel.txt");
	await mkdir(workspace);
	await mkdir(temporary);
	await writeFile(sentinel, "outside unchanged");
	return { root, workspace, temporary, sentinel };
}

/**
 * 只移除本次测试创建且保持原身份的临时目录
 * @param fixture 当前测试独占的夹具
 */
async function disposeFixture(fixture: IFixture): Promise<void> {
	assert.equal(await realpath(fixture.root), fixture.root);
	await rm(fixture.root, { recursive: true, force: true });
}

/**
 * 产生调用项目 Node 的受限启动请求
 * @param fixture 已建立的测试目录和临时目录
 * @param source 受信任测试程序的固定源码
 * @param inputMode 本次要覆盖的输入模式
 */
function invocation(fixture: IFixture, source: string, inputMode: "none" | "pipe"): IWindowsInvocation {
	return {
		workspaceRoot: fixture.workspace, cwd: fixture.workspace,
		program: process.execPath, args: ["-e", source], inputMode,
		env: windowsChildEnvironment(fixture.workspace, fixture.temporary),
	};
}

/**
 * 统一读取进程存活状态，只把 Windows 确认进程不存在视为已回收
 * @param pid 测试夹具实际报告的进程 ID
 */
function alive(pid: number): boolean {
	try {
		return process.kill(pid, 0);
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ESRCH") {
			return false;
		}

		throw error;
	}
}

/**
 * 等待 Windows 通报给定进程均已结束
 * @param pids 实际报告且已经验证存在的测试进程
 */
async function waitForExit(pids: readonly number[]): Promise<void> {
	const deadline: number = performance.now() + 6000;
	while (pids.some(alive) && performance.now() < deadline) {
		await delay(20);
	}

	assert.ok(!pids.some(alive), `Windows Job 未回收测试进程：${pids.join(",")}`);
}

/** 核对受限写入、UTF-8 双向输入与退出码 */
async function restrictedWriting(): Promise<void> {
	const fixture: IFixture = await createFixture();
	const stdout: Buffer[] = [];
	const stderr: Buffer[] = [];
	/**
	 * 按管道来源收集原始输出
	 * @param channel 当前管道类型
	 * @param bytes 本次到达的原始字节
	 */
	function capture(channel: TOutputChannel, bytes: Uint8Array): void {
		(channel === "stdout" ? stdout : stderr).push(Buffer.from(bytes));
	}

	try {
		const source: string = [
			"const fs = require('node:fs');",
			"const path = require('node:path');",
			"if (process.send || process.env.NODE_CHANNEL_FD) process.exit(3);",
			"let text = '';",
			"process.stdin.setEncoding('utf8');",
			"process.stdin.on('data', chunk => { text += chunk; });",
			"process.stdin.on('end', () => {",
			"  fs.writeFileSync('before.txt', 'before');",
			"  fs.writeFileSync('before.txt', text);",
			"  fs.renameSync('before.txt', 'verified.txt');",
			"  fs.writeFileSync('disposable.txt', 'temporary');",
			"  fs.unlinkSync('disposable.txt');",
			"  fs.writeFileSync(path.join(process.env.TEMP, 'verified.tmp'), 'temp');",
			`  try { fs.writeFileSync(${JSON.stringify(fixture.sentinel)}, 'bad'); process.exit(2); }`,
			"  catch (error) { process.stderr.write(error.code); }",
			"  process.stdout.write(text); process.exitCode = 23;",
			"});",
		].join("\n");
		const signal: AbortSignal = new AbortController().signal;
		const started: TBackendStart = await startWindowsWorkspace(invocation(fixture, source, "pipe"), capture, signal);
		assert.equal(started.status, "started", JSON.stringify(started));
		try {
			await started.process.writeStdin("工作区😀", signal);
			await started.process.closeStdin(signal);
			const result: TBackendExit = await started.process.exited;
			assert.deepEqual(result, { status: "exited", exitCode: 23 });
			assert.equal(Buffer.concat(stdout).toString(), "工作区😀");
			assert.match(Buffer.concat(stderr).toString(), /^(?:EPERM|EACCES)$/u);
			assert.equal(await readFile(join(fixture.workspace, "verified.txt"), "utf8"), "工作区😀");
			assert.equal(await readFile(join(fixture.temporary, "verified.tmp"), "utf8"), "temp");
			assert.equal(await readFile(fixture.sentinel, "utf8"), "outside unchanged");
		} finally {
			await started.process.stop();
		}
	} finally {
		await disposeFixture(fixture);
	}
}

/** 生成会启动一个持续存活的 Node 孙进程的测试程序 */
function treeProgram(): string {
	return [
		"const { spawn } = require('node:child_process');",
		"const leaf = spawn(process.execPath, [ '-e', 'console.log(\"leaf=\" + process.pid);"
			+ "setInterval(() => {}, 1000)' ], { stdio: 'inherit', windowsHide: true });",
		"leaf.on('spawn', () => { console.log('root=' + process.pid); console.log('helper=' + process.ppid); });",
		"setInterval(() => {}, 1000);",
	].join("\n");
}

/**
 * 从测试专用 PID 记录读取 root、leaf 和可信 helper
 * @param text 累积的标准输出
 */
function extractTree(text: string): number[] | undefined {
	const root: string | undefined = /root=(?<pid>\d+)\r?\n/u.exec(text)?.groups?.["pid"];
	const leaf: string | undefined = /leaf=(?<pid>\d+)\r?\n/u.exec(text)?.groups?.["pid"];
	const helper: string | undefined = /helper=(?<pid>\d+)\r?\n/u.exec(text)?.groups?.["pid"];
	return root === undefined || leaf === undefined || helper === undefined
		? undefined : [Number(helper), Number(root), Number(leaf)];
}

/** 模拟 DSH 所在的可信 helper 意外退出，确认 Job 内的后代消失 */
async function helperDeath(): Promise<void> {
	const fixture: IFixture = await createFixture();
	let stdout: string = "";
	let stderr: string = "";
	/**
	 * 记录当前受限进程 PID 和启动诊断
	 * @param channel 子进程输出来源
	 * @param bytes 输出块
	 */
	function capture(channel: TOutputChannel, bytes: Uint8Array): void {
		if (channel === "stdout") {
			stdout += Buffer.from(bytes).toString();
		} else {
			stderr += Buffer.from(bytes).toString();
		}
	}

	try {
		const started: TBackendStart = await startWindowsWorkspace(
			invocation(fixture, treeProgram(), "none"), capture, new AbortController().signal,
		);
		assert.equal(started.status, "started", JSON.stringify(started));
		try {
			const deadline: number = performance.now() + 7000;
			let pids: number[] | undefined = extractTree(stdout);
			while (pids === undefined && performance.now() < deadline) {
				await delay(20);
				pids = extractTree(stdout);
			}

			assert.ok(pids !== undefined, `受限进程树未启动：${stdout}\n${stderr}`);
			const helper: number | undefined = pids[0];
			assert.ok(helper !== undefined && helper !== process.pid && pids.every(alive));
			process.kill(helper);
			const result: TBackendExit = await started.process.exited;
			assert.equal(result.status, "spawn_failed");
			await waitForExit(pids);
		} finally {
			await started.process.stop();
		}
	} finally {
		await disposeFixture(fixture);
	}
}

/** 模拟监督进程突然结束，由 Windows 关闭它独占的外层 Job 句柄 */
async function supervisorDeath(): Promise<void> {
	const fixture: IFixture = await createFixture();
	const module: string = new URL("./workspace.ts", import.meta.url).href;
	const launch: IWindowsInvocation = invocation(fixture, treeProgram(), "none");
	const source: string = [
		`import { startWindowsWorkspace } from ${JSON.stringify(module)};`,
		`const config = ${JSON.stringify(launch)};`,
		"const result = await startWindowsWorkspace(config, output, new AbortController().signal);",
		"if (result.status === 'started') await result.process.exited;",
		"else { console.log(JSON.stringify(result)); process.exitCode = 1; }",
		"function output(channel, data) {",
		"  (channel === 'stdout' ? process.stdout : process.stderr).write(data);",
		"}",
	].join("\n");
	const parent: ChildProcess = spawn(process.execPath, [
		"--import", import.meta.resolve("tsx"), "--input-type=module", "-e", source,
	], { env: windowsChildEnvironment(fixture.workspace, fixture.temporary), windowsHide: true });
	const closed: Promise<unknown[]> = once(parent, "close");
	let text: string = "";
	let diagnostic: string = "";
	/**
	 * 记录实际受限子孙进程提供给监督方的输出
	 * @param bytes 输出块
	 */
	function capture(bytes: Buffer): void {
		text += bytes.toString();
	}

	/**
	 * 保存夹具启动诊断
	 * @param bytes 诊断字节块
	 */
	function captureError(bytes: Buffer): void {
		diagnostic += bytes.toString();
	}

	parent.stdout?.on("data", capture);
	parent.stderr?.on("data", captureError);
	try {
		const deadline: number = performance.now() + 7000;
		let pids: number[] | undefined = extractTree(text);
		while (pids === undefined && typeof parent.exitCode !== "number" && performance.now() < deadline) {
			await delay(20);
			pids = extractTree(text);
		}

		assert.ok(pids !== undefined, `受限进程树未启动：${text}\n${diagnostic}`);
		assert.ok(pids.every(alive));
		parent.kill();
		await closed;
		await waitForExit(pids);
	} finally {
		parent.kill();
		await closed;
		await disposeFixture(fixture);
	}
}

void test("Windows AclSandbox 只写入工作区并经 pipe 返回 Unicode 和退出码",
	{ skip: !isWindowsX64, timeout: 25_000 }, restrictedWriting);
void test("Windows workspace helper 意外退出时回收受限子孙进程",
	{ skip: !isWindowsX64, timeout: 25_000 }, helperDeath);
void test("Windows workspace Job 在监督进程异常结束时回收受限子孙进程",
	{ skip: !isWindowsX64, timeout: 25_000 }, supervisorDeath);
