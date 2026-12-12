import assert from "node:assert/strict";
import { link, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { test } from "node:test";

import { registerModelCredentialVariable } from "../../localEnvironment.js";
import { ExecutionSession, type IHostApproval, type THostApprover } from "../session.js";
import type { IExecutionBackend, IExecutionReport, TApplyPatchResult, TExecutionResult } from "../types.js";
import type * as windowsBackend from "./backend.js";
import { windowsChildEnvironment } from "./invocation.js";

const isWindowsX64: boolean = process.platform === "win32" && process.arch === "x64";

/**
 * 取出已成功交回或结算作业的结果
 * @param result 工具返回的状态或失败
 */
function report(result: TExecutionResult): IExecutionReport {
	assert.ok("output" in result, JSON.stringify(result));
	return result;
}

/**
 * 生成 PowerShell 可安全解析的测试路径参数
 * @param text 临时夹具的绝对路径
 */
function quotePowerShell(text: string): string {
	return `'${text.replaceAll("'", "''")}'`;
}

/**
 * 删除本测试在系统临时目录创建的独占夹具
 * @param base 已解析的临时父目录
 * @param fixture 随机生成的专有目录
 */
async function cleanFixture(base: string, fixture: string): Promise<void> {
	const target: string = await realpath(fixture);
	assert.match(relative(base, target), /^nano-phase2-[A-Za-z0-9]+$/u);
	await rm(target, { recursive: true, force: true });
}

/** 核验受限 shell、原生文件守卫和受限补丁 worker 在同一会话生效 */
async function workspaceIntegration(): Promise<void> {
	const base: string = await realpath(tmpdir());
	const fixture: string = await mkdtemp(join(base, "nano-phase2-"));
	const root: string = join(fixture, "workspace");
	const outside: string = join(fixture, "outside");
	const sentinel: string = join(outside, "sentinel.txt");
	const { createWindowsExecutionBackend }: typeof windowsBackend = await import("./backend.js");
	const backend: IExecutionBackend = createWindowsExecutionBackend();
	/**
	 * 批准仅针对外部夹具文件的一次写入
	 * @param request 实际展示给用户的请求
	 */
	function approveHost(request: IHostApproval): ReturnType<THostApprover> {
		assert.equal(request.action.kind, "patch");
		assert.deepEqual(request.action.paths, [sentinel]);
		return Promise.resolve("once");
	}

	const session: ExecutionSession = new ExecutionSession({ workspaceRoot: root, backend, approveHost });
	try {
		await mkdir(root);
		await mkdir(outside);
		await writeFile(sentinel, "unchanged", "utf8");
		const linkedDirectory: string = join(root, "outside-junction");
		await symlink(outside, linkedDirectory, "junction");
		const command: string = [
			"Set-Content -LiteralPath .\\draft.txt -Value '原稿'",
			"Add-Content -LiteralPath .\\draft.txt -Value '新增行'",
			"Rename-Item -LiteralPath .\\draft.txt -NewName final.txt",
			"Get-Content -LiteralPath .\\final.txt",
			"Write-Output \"Windows’s Unicode\"",
			"Remove-Item -LiteralPath .\\final.txt",
			"Write-Output $ExecutionContext.SessionState.LanguageMode",
			`try { Set-Content -LiteralPath ${quotePowerShell(sentinel)} -Value 'blocked' -ErrorAction Stop; exit 41 }`,
			"catch { Write-Output 'outside-denied' }",
			"try { Set-Content -LiteralPath .\\outside-junction\\sentinel.txt -Value 'blocked' -ErrorAction Stop; exit 42 }",
			"catch { Write-Output 'junction-denied' }",
			"cmd.exe /d /c exit 17",
		].join("\n");
		const ran: IExecutionReport = report(await session.execCommand({ command, description: "核验受限写入和退出码" }));
		assert.equal(ran.status, "exited");
		assert.equal(ran.exitCode, 17);
		assert.match(ran.shell ?? "", /^(?:powershell-7|windows-powershell-5\.1)$/u);
		assert.match(JSON.stringify(ran.output), /原稿.*新增行.*Windows’s Unicode.*Language.*outside-denied.*junction-denied/u);
		assert.equal(await readFile(sentinel, "utf8"), "unchanged");
		assert.equal((await session.readFile({ path: "outside-junction/sentinel.txt" })).status, "unavailable");
		assert.equal((await session.readFile({ path: sentinel })).status, "ok");

		const add: string = "*** Begin Patch\n*** Add File: result.txt\n+受限补丁\n*** End Patch";
		const patched: TApplyPatchResult = await session.applyPatch({ patch: add });
		assert.partialDeepStrictEqual(patched, {
			status: "applied", applied: [join(root, "result.txt")], conflicts: [],
			evidence: [{ kind: "add", afterPath: join(root, "result.txt"), additions: 1 }],
		});
		assert.equal(await readFile(join(root, "result.txt"), "utf8"), "受限补丁\n");

		const peer: string = join(outside, "pnpm-style-hardlink.txt");
		await link(join(root, "result.txt"), peer);
		assert.equal((await stat(peer)).nlink, 2);
		const update: string = "*** Begin Patch\n*** Update File: result.txt\n@@\n-受限补丁\n+新内容\n*** End Patch";
		const refused: TApplyPatchResult = await session.applyPatch({ patch: update });
		assert.notEqual(refused.status, "applied");
		assert.equal(await readFile(peer, "utf8"), "受限补丁\n");
		const hostPatch: string = `*** Begin Patch\n*** Update File: ${sentinel}\n@@\n-unchanged\n+approved\n*** End Patch`;
		assert.equal((await session.applyPatch({ patch: hostPatch, hostReason: "只更新测试哨兵" })).status, "applied");
		assert.equal(await readFile(sentinel, "utf8"), "approved");
		assert.equal(session.scope, "workspace");
		assert.deepEqual((await readdir(root)).sort(), ["outside-junction", "result.txt"]);
	} finally {
		await session.close();
		await cleanFixture(base, fixture);
	}
}

/** 验证真实后端能持续排空日志并返回 Node 解释器退出状态 */
async function drainCodeOutput(): Promise<void> {
	const base: string = await realpath(tmpdir());
	const fixture: string = await mkdtemp(join(base, "nano-phase2-"));
	const { createWindowsExecutionBackend }: typeof windowsBackend = await import("./backend.js");
	const session: ExecutionSession = new ExecutionSession({
		workspaceRoot: fixture, backend: createWindowsExecutionBackend(),
	});
	const source: string = [
		"process.stdout.write('界'.repeat(100000));",
		"process.stderr.write('drained');",
		"process.exitCode = 23;",
	].join("\n");
	try {
		let result: IExecutionReport = report(await session.runCode({
			language: "javascript", source, description: "验证大量输出及脚本清理",
		}));
		assert.equal(result.status, "exited");
		assert.equal(result.exitCode, 23);
		assert.equal(result.output.expired, true);
		assert.ok(result.output.endCursor - result.startCursor <= 256 * 1024);
		while (result.output.truncated) {
			result = report(await session.writeStdin({
				sessionId: result.sessionId, cursor: result.output.nextCursor,
			}));
		}

		assert.match(JSON.stringify(result.output), /drained/u);
		assert.deepEqual(await readdir(fixture), []);
		const timed: IExecutionReport = report(await session.runCode({
			language: "javascript", source: "setInterval(() => {}, 1000);", description: "验证真实硬超时",
			timeoutMs: 100,
		}));
		assert.equal(timed.status, "timed_out");
		assert.deepEqual(await readdir(fixture), []);
	} finally {
		await session.close();
		await cleanFixture(base, fixture);
	}
}

/** 验证构造本机进程环境时只交付工具所需变量 */
function filterEnvironment(): void {
	registerModelCredentialVariable("userdomain");
	const env: Record<string, string> = windowsChildEnvironment("C:\\workspace", "C:\\workspace\\tmp", {
		SystemRoot: "C:\\Windows",
		OPENAI_API_KEY: "fixture-only", LMNR_PROJECT_API_KEY: "fixture-only", NODE_OPTIONS: "fixture-only",
		USERDOMAIN: "profile-credential-fixture",
	});
	assert.equal(env["TEMP"], "C:\\workspace\\tmp");
	assert.equal(env["TMP"], env["TEMP"]);
	assert.match(env["PATHEXT"] ?? "", /\.EXE/u);
	assert.equal(env["OPENAI_API_KEY"], undefined);
	assert.equal(env["LMNR_PROJECT_API_KEY"], undefined);
	assert.equal(env["USERDOMAIN"], undefined);
	assert.equal(env["NODE_OPTIONS"], undefined);
}

void test("Windows workspace 允许区内修改，拒绝外部写入并通过受限 worker 写补丁",
	{ skip: !isWindowsX64 }, workspaceIntegration);
void test("Windows runCode 持续排空 UTF-8 输出并清理工作区临时文件",
	{ skip: !isWindowsX64 }, drainCodeOutput);
void test("Windows helper 环境保留 PATHEXT 并排除模型和加载器凭据", filterEnvironment);
