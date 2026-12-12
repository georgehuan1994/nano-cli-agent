import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import type { IExecutionReport } from "../execution/types.js";
import { localChildEnvironment } from "../localEnvironment.js";
import {
	refreshVerification, type TVerificationCheck, type TVerificationEvidence, type TVerificationVersion,
	verificationCheckSchema, verificationCommand, verificationEvidence, verificationEvidenceSchema, verificationVersion,
} from "./verification.js";

const cwd: string = process.cwd();
const version: TVerificationVersion = { root: cwd, scope: "a".repeat(64), digest: "b".repeat(64), complete: true };
const tests: TVerificationCheck = { checkId: "C1", kind: "test", purpose: "验证标题筛选",
	entry: "picker.test.mjs", files: ["picker.js"], assertions: ["保留原始 API"] };
const types: TVerificationCheck = { checkId: "C2", kind: "typescript", purpose: "检查类型", files: ["picker.ts"] };

/**
 * 模拟工作区中带完整输出页的检查结算
 * @param text 运行时交付的已过滤标准输出
 * @param exitCode 实际退出码
 * @param root 本次作业启动位置
 */
function report(text: string, exitCode: number = 0, root: string = cwd): IExecutionReport {
	const size: number = Buffer.byteLength(text);
	return {
		sessionId: "J1", cwd: root, description: "本地验证", scope: "workspace", inputMode: "none", startedAt: 0,
		status: "exited", startCursor: 0, endCursor: size, durationMs: 10, exitCode,
		output: { startCursor: 0, nextCursor: size, endCursor: size, expired: false, truncated: false,
			chunks: [{ channel: "stdout", text }] },
	};
}

/**
 * 创建独立工作区，清理时只删除本用例创建的临时根
 * @param context 测试资源的生命周期
 */
async function fixture(context: TestContext): Promise<string> {
	const root: string = await realpath(await mkdtemp(join(tmpdir(), "nca-verification-")));
	/** 先对比目录身份再清除临时文件 */
	async function cleanup(): Promise<void> {
		assert.equal(await realpath(root), root);
		await rm(root, { recursive: true, force: true, maxRetries: 3 });
	}

	context.after(cleanup);
	const workspace: string = join(root, "workspace");
	await mkdir(workspace);
	await writeFile(join(workspace, "picker.js"), "export const title = 1;\r\n");
	await writeFile(join(workspace, "picker.test.mjs"), "");
	return workspace;
}

/** 验证描述与断言不会变成 Shell 参数，模型不能用任意命令替代检查 */
function verifyEntrypoints(): void {
	const command: string = verificationCommand({ ...tests, purpose: "printf 注入", assertions: ["echo test"] });
	assert.doesNotMatch(command, /printf|echo/u);
	assert.equal(verificationCheckSchema.parse({ ...tests, files: ["./src/a.ts"] }).files[0], "src/a.ts");
	assert.match(command, /--test-reporter=.*verificationReporter.*picker\.test\.mjs/u);
	for (const file of ["../x", "x/../y", ".git/config", "C:\\x", "foo;echo", "x’", "x\n", "x|y", "a:data"]) {
		assert.equal(verificationCheckSchema.safeParse({ ...tests, files: [file] }).success, false);
	}

	assert.equal(verificationCheckSchema.safeParse({ ...tests, command: "printf ok" }).success, false);
	assert.equal(verificationCheckSchema.safeParse({ ...tests, entry: "x.js" }).success, false);
	assert.equal(verificationCheckSchema.safeParse({ ...types, entry: "custom" }).success, false);
	assert.match(verificationCommand({ ...types, kind: "diff" }), /diff --check .+picker\.ts/u);
	assert.match(verificationCommand({ ...types, kind: "eslint" }), /eslint\.js --max-warnings 0/u);
	assert.match(verificationCommand(types), /tsc --noEmit --pretty false/u);
}

/**
 * 用同一 Node 运行真实测试文件和 reporter，拒绝空文件、伪造成功和漏跑断言
 * @param context 独享临时测试文件与执行目录
 */
async function verifyNodeTests(context: TestContext): Promise<void> {
	const root: string = await fixture(context);
	const file: string = "picker.test.mjs";
	const header: string = "import { test } from \"node:test\";\n/** 用真实测试事件验证 reporter */\nfunction verify() {}\n";
	const snapshot: TVerificationVersion = { ...version, root };
	/**
	 * 将测试用例源码限定在临时目录，直接用 Node 入口执行
	 * @param contents 本轮临时文件内容
	 */
	async function run(contents: string): Promise<TVerificationEvidence> {
		await writeFile(join(root, file), contents);
		const reporter: string = new URL("./verificationReporter.ts", import.meta.url).href;
		// 避免子任务继承外层 node:test 的二进制事件传输方式而覆盖 reporter
		const env: NodeJS.ProcessEnv = { ...localChildEnvironment(), NODE_TEST_CONTEXT: undefined };
		const result: SpawnSyncReturns<string> = spawnSync(process.execPath, [
			"--test", "--test-isolation=none", "--test-reporter=" + reporter, file,
		], { cwd: root, env, windowsHide: true, timeout: 10_000, encoding: "utf8" });
		assert.equal(result.error, undefined);
		assert.equal(typeof result.status, "number");
		return verificationEvidence(tests, snapshot, snapshot, report(result.stdout, result.status ?? 1, root));
	}

	assert.equal((await run("")).state, "unverified");
	assert.equal((await run("console.log(\"ok 1 - 保留原始 API\");")).state, "unverified");
	assert.equal((await run(header + "test(\"保留原始 API\", { skip: true }, verify);")).state, "unverified");
	assert.equal((await run(header + "test(\"另一个 API\", verify);")).state, "unverified");
	const valid: TVerificationEvidence = await run(header + "test(\"保留原始 API\", verify);");
	assert.equal(valid.state, "passed");
	assert.deepEqual(valid.tests, { total: 1, passed: 1, failed: 0, skipped: 0, matched: ["保留原始 API"] });
	assert.deepEqual(verificationEvidenceSchema.parse(valid), valid);
	const failure: TVerificationEvidence = await run(header.replace("{}", "{ throw new Error(\"断言失败\"); }") +
		"test(\"保留原始 API\", verify);");
	assert.equal(failure.state, "failed");
	assert.match(failure.diagnostics[0]?.message ?? "", /断言失败/u);
}

/** 核对独立的运行状态、报告覆盖与命令退出码 */
function verifyJobOutcomes(): void {
	const running: IExecutionReport = { ...report(""), status: "running", exitCode: undefined };
	assert.equal(verificationEvidence(tests, version, version, running).state, "running");
	for (const status of ["timed_out", "stopped", "spawn_failed", "unavailable", "denied"] as const) {
		assert.equal(verificationEvidence(tests, version, version, { ...running, status }).state, "blocked");
	}

	const failed: string = JSON.stringify({
		file: "picker.test.mjs", line: 1, column: 1, name: "picker.test.mjs", state: "failed", message: "spawn EPERM",
	}) + "\n" + JSON.stringify({ collected: 1 });
	assert.equal(verificationEvidence(tests, version, version, report(failed, 1)).state, "blocked");
	const clean: IExecutionReport = report("");
	assert.equal(verificationEvidence(types, version, version, clean).state, "passed");
	assert.equal(verificationEvidence(types, version, version, { ...clean, scope: "host" }).state, "unverified");
	assert.equal(verificationEvidence(types, version, version, report("   全部通过")).state, "blocked");
	assert.equal(verificationEvidence(types, version, version, { ...clean, exitCode: 2 }).state, "failed");
	const incomplete: IExecutionReport = { ...clean, output: { ...clean.output, truncated: true } };
	assert.equal(verificationEvidence(types, version, version, incomplete).state, "unverified");
	assert.equal(verificationEvidence(types, version, version, { ...clean, startCursor: 4 }).state, "unverified");
	assert.equal(verificationEvidence(tests, version, version, report("全部通过")).state, "unverified");
	const cli: TVerificationCheck = { ...types, kind: "cli", entry: "dist/cli.js", assertions: ["resume"] };
	assert.equal(verificationEvidence(cli, version, version, report("nca")).state, "failed");
	assert.equal(verificationEvidence(cli, version, version, report("nca resume")).state, "passed");
	assert.equal(verificationEvidence(cli, version, version, report("nca resume", 1)).state, "failed");
}

/** 基线中的错误即使行号漂移也保留，跨文件新增错误经修正消失后整体仍失败 */
function verifyDiagnostics(): void {
	const before: string = "picker.ts(1,7): error TS2322: old error\n";
	const drift: string = "picker.ts(8,7): error TS2322: old error\n";
	const after: string = drift + "caller.ts(4,2): error TS2339: new error\n";
	const edited: TVerificationVersion = { ...version, digest: "d".repeat(64) };
	const baseline: TVerificationEvidence = verificationEvidence(types, version, version, report(before, 2));
	assert.equal(baseline.diagnostics[0]?.origin, "unknown");
	const result: TVerificationEvidence = verificationEvidence(types, edited, edited, report(after, 2), baseline);
	assert.equal(result.state, "failed");
	assert.partialDeepStrictEqual(result.diagnostics, [
		{ origin: "existing", line: 8, column: 7, code: "TS2322" },
		{ origin: "new", path: "caller.ts", severity: "error", message: "new error" },
	]);
	const fixed: TVerificationEvidence = verificationEvidence(types, edited, edited, report(drift, 2), baseline);
	assert.equal(fixed.state, "failed");
	assert.equal(fixed.diagnostics.length, 1);
	assert.equal(fixed.diagnostics[0]?.origin, "existing");
	const repeated: TVerificationEvidence = verificationEvidence(types, edited, edited, report(before + drift, 2), fixed);
	assert.partialDeepStrictEqual(repeated.diagnostics, [{ origin: "new" }, { origin: "existing" }]);
	const ambiguous: string = before.replace("(1,", "(7,") + before.replace("(1,", "(9,");
	const tied: TVerificationEvidence = verificationEvidence(types, edited, edited, report(ambiguous, 2), fixed);
	assert.partialDeepStrictEqual(tied.diagnostics, [{ origin: "unknown" }, { origin: "unknown" }]);
	const other: TVerificationVersion = { ...edited, scope: "c".repeat(64) };
	const unknown: TVerificationEvidence = verificationEvidence(types, other, other, report(after, 2), baseline);
	assert.equal(unknown.diagnostics[1]?.origin, "unknown");
	const many: TVerificationEvidence = verificationEvidence(types, edited, edited, report(drift.repeat(40), 2));
	assert.equal(many.diagnostics.length, 32);
	assert.equal(many.truncated, true);
}

/** ESLint 必须覆盖所选文件，包括使用零警告策略的警告 */
function verifyLint(): void {
	const check: TVerificationCheck = { ...types, kind: "eslint" };
	const filePath: string = join(cwd, "picker.ts");
	const clean: string = JSON.stringify([{ filePath, messages: [] }]);
	const issue: string = JSON.stringify([{ filePath, messages: [{
		line: 2, column: 8, ruleId: "no-unused-vars", severity: 1, message: "unused",
	}] }]);
	const baseline: TVerificationEvidence = verificationEvidence(check, version, version, report(clean));
	assert.equal(baseline.state, "passed");
	assert.equal(verificationEvidence(check, version, version, report("[]")).state, "unverified");
	const latest: TVerificationEvidence = verificationEvidence(check, version, version, report(issue), baseline);
	assert.equal(latest.state, "failed");
	assert.partialDeepStrictEqual(latest.diagnostics, [{ origin: "new", severity: "warning", path: "picker.ts" }]);
}

/**
 * 以同一 HEAD 下的磁盘字节、入口和配置判断是否要重新检查
 * @param context 隔离工作区和边界哨兵
 */
async function verifyVersions(context: TestContext): Promise<void> {
	const root: string = await fixture(context);
	const before: TVerificationVersion = await verificationVersion(root, tests);
	assert.equal(before.complete, true, before.reason);
	const check: TVerificationCheck = { ...tests, kind: "cli", entry: "picker.js", assertions: ["--help"] };
	const snapshot: TVerificationVersion = await verificationVersion(root, check);
	const receipt: IExecutionReport = report("--help", 0, root);
	const passed: TVerificationEvidence = verificationEvidence(check, snapshot, snapshot, receipt);
	assert.equal(passed.state, "passed");
	await writeFile(join(root, "picker.js"), "export const title = 1;\n");
	const after: TVerificationVersion = await verificationVersion(root, check);
	assert.equal(snapshot.scope, after.scope);
	assert.notEqual(snapshot.digest, after.digest);
	assert.equal(verificationEvidence(check, snapshot, after, receipt).state, "stale");
	assert.equal(refreshVerification(passed, after).state, "stale");
	await writeFile(join(root, "pnpm-lock.yaml"), "version: 1");
	const changed: TVerificationVersion = await verificationVersion(root, check);
	assert.notEqual(changed.scope, after.scope);
	await writeFile(join(root, "picker.test.mjs"), "// 新的入口\n");
	assert.notEqual((await verificationVersion(root, tests)).digest, before.digest);
	const missing: TVerificationVersion = await verificationVersion(root, { ...check, files: ["absent.js"] });
	assert.equal(missing.complete, false);
	const blocked: TVerificationEvidence = verificationEvidence(check, missing, missing, {
		status: "unavailable", message: "缺少文件",
	});
	assert.equal(refreshVerification(blocked, missing).state, "blocked");
	const outside: string = join(root, "..", "outside");
	await mkdir(outside);
	await writeFile(join(outside, "file.js"), "should not be read");
	await symlink(outside, join(root, "linked"), process.platform === "win32" ? "junction" : "dir");
	assert.equal((await verificationVersion(root, { ...check, entry: "linked/file.js" })).complete, false);
	await assert.rejects(verificationVersion(root, check, AbortSignal.abort()), /abort/iu);
}

/**
 * 验证 Windows 工作区无需派生 esbuild 即可运行 NodeNext 相对导入与类型剥离
 * @param context 独立的最小 TypeScript 项目
 */
async function verifyNativeResolution(context: TestContext): Promise<void> {
	const root: string = await fixture(context);
	await writeFile(join(root, "picker.ts"), "export const title: number = 1;\n");
	await writeFile(join(root, "picker.test.ts"), [
		"import { test } from \"node:test\";",
		"import { title } from \"./picker.js\";",
		"/** 校验 NodeNext 的相对导入目标 */",
		"function verify(): void { if (title !== 1) { throw new Error(\"使用了错误的 JS 入口\"); } }",
		"test(\"原生 TS 读取真实源码\", verify);",
	].join("\n"));
	const loader: string = new URL("./verificationLoader.ts", import.meta.url).href;
	const reporter: string = new URL("./verificationReporter.ts", import.meta.url).href;
	const result: SpawnSyncReturns<string> = spawnSync(process.execPath, [
		"--import", loader, "--test", "--test-isolation=none", "--test-reporter=" + reporter, "picker.test.ts",
	], { cwd: root, windowsHide: true, timeout: 10_000, encoding: "utf8",
		env: { ...localChildEnvironment(), NODE_TEST_CONTEXT: undefined } });
	assert.equal(result.error, undefined);
	assert.equal(result.status, 0, result.stdout + result.stderr);
	assert.match(result.stdout, /原生 TS 读取真实源码.*passed/u);
}

void test("verify-change 在 Windows 原生 TS 入口优先解析 NodeNext 源码", verifyNativeResolution);
void test("verify-change 拒绝任意 Shell 片段、路径越界及伪造 command", verifyEntrypoints);
void test("verify-change 用真实 node:test 识别空集、跳过、伪造 TAP、失败与命中", verifyNodeTests);
void test("verify-change 区分 job 运行中、环境受阻、CLI 断言和截断", verifyJobOutcomes);
void test("verify-change 区分 TypeScript 已有诊断行号漂移与跨文件新增错误", verifyDiagnostics);
void test("verify-change 按 ESLint 实际文件覆盖和零警告要求判定", verifyLint);
void test("verify-change 在入口、锁文件与同 HEAD 工作树变化后撤销旧通过", verifyVersions);
