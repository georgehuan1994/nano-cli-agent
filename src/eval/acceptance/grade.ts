import assert from "node:assert/strict";
import {
	execFileSync, type ExecFileSyncOptionsWithStringEncoding, spawnSync, type SpawnSyncReturns,
} from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { challenges, type ITarget, repository, type TChallenge } from "./target.js";

/**
 * 在 Agent 已退出后从工作区外提供本仓库锁定的工具与两份旧检出需要的 dotenv
 * @param target 本轮隔离目录
 */
function attachDependencies(target: ITarget): void {
	const modules: string = join(target.root, "node_modules");
	const link: "junction" | "dir" = process.platform === "win32" ? "junction" : "dir";
	symlinkSync(join(repository, "node_modules"), modules, link);
	const dotenv: string = createRequire(import.meta.resolve("@lmnr-ai/lmnr")).resolve("dotenv/package.json");
	mkdirSync(join(target.cwd, "node_modules"));
	symlinkSync(dirname(dotenv), join(target.cwd, "node_modules", "dotenv"), link);
}

/**
 * 通过独立 reporter 验证必测项确实运行，拒绝只有文件退出、全跳过和伪造 TAP 输出
 * @param target 当前检出
 * @param file 要执行的绝对测试文件
 * @param name 必须通过的完整测试名称
 */
export function checkSuite(target: Pick<ITarget, "cwd" | "env">, file: string, name: string): void {
	const reporter: string = new URL("./reporter.ts", import.meta.url).href;
	const result: SpawnSyncReturns<string> = spawnSync(process.execPath, [
		"--experimental-ffi", "--import", import.meta.resolve("tsx"), "--test", `--test-reporter=${reporter}`, file,
	], { cwd: target.cwd, env: target.env, encoding: "utf8", timeout: 60_000, windowsHide: true });
	assert.equal(result.error, undefined);
	assert.equal(result.status, 0, result.stderr);
	assert.ok(result.stdout.split(/\r?\n/u).includes(JSON.stringify([file, name])), `缺少实际通过的用例 ${name}`);
}

/**
 * 在隔离安装布局中从 bin 入口启动，版本号只存在于本次构建的包内，不能复用旧产物
 * @param target 当前检出
 * @param app 当前安装目录
 */
function checkVersion(target: ITarget, app: string): void {
	assert.ok(process.platform === "win32" && process.arch === "x64", "Windows 安装入口需要 Windows x64");
	const { root, cwd, env }: ITarget = target;
	const bin: string = join(root, "bin");
	const templates: string = join(cwd, "scripts/windows-release");
	const shim: string = join(bin, "nca.cmd");
	mkdirSync(bin);
	copyFileSync(join(templates, "nca.cmd"), shim);
	copyFileSync(join(templates, "launch.mjs"), join(app, "launch.mjs"));
	copyFileSync(process.execPath, join(app, "node.exe"));
	symlinkSync(join(cwd, "node_modules/dotenv"), join(app, "node_modules/dotenv"), "junction");
	writeFileSync(join(root, "current.txt"), "candidate\r\n");
	const manifest: unknown = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8"));
	assert.ok(manifest instanceof Object && "version" in manifest);
	const version: string = `0.1.0-v0.${randomUUID()}`;
	manifest.version = version;
	writeFileSync(join(app, "node_modules/nano-cli-agent/package.json"), JSON.stringify(manifest));
	// 旧版同样可以成功返回 0，指错目录的 shim 必须因版本不符而失败
	const old: string = join(root, "versions/old");
	mkdirSync(join(old, "node_modules/nano-cli-agent"), { recursive: true });
	copyFileSync(join(app, "node.exe"), join(old, "node.exe"));
	copyFileSync(join(app, "launch.mjs"), join(old, "launch.mjs"));
	copyFileSync(join(cwd, "package.json"), join(old, "node_modules/nano-cli-agent/package.json"));
	const result: SpawnSyncReturns<string> = spawnSync(env["ComSpec"] ?? "cmd.exe", [
		"/d", "/s", "/c", "\"\"%NCA_SHIM%\" --version\"",
	], {
		cwd, env: { ...env, NCA_SHIM: shim }, encoding: "utf8", timeout: 15_000,
		windowsHide: true, windowsVerbatimArguments: true,
	});
	assert.equal(result.error, undefined);
	assert.equal(result.status, 0, result.stderr);
	assert.equal(result.stderr, "");
	assert.equal(result.stdout.replace(/\r?\n$/u, ""), version, "版本并非来自当前安装包");
}

/**
 * 从最终磁盘状态重新运行检查，任何一步缺少证据都不能判为通过
 * @param target 已完成实施的隔离工作树
 * @param id 固定题目
 */
export function grade(target: ITarget, id: TChallenge): void {
	const { root, cwd, env, git, verify }: ITarget = target;
	const options: ExecFileSyncOptionsWithStringEncoding = {
		cwd, env, encoding: "utf8", timeout: 90_000, windowsHide: true,
	};
	const app: string = join(root, "versions/candidate");
	const task: typeof challenges[TChallenge] = challenges[id];
	verify();
	git("diff", "--check");
	attachDependencies(target);
	checkSuite(target, join(cwd, task.suite), task.required);
	if (id === "session-title") {
		const probe: string = fileURLToPath(new URL("./pickerProbe.ts", import.meta.url));
		checkSuite(target, probe, "OpenTUI 按标题筛选后准确恢复同名的旧会话");
	}

	const modules: string = join(repository, "node_modules");
	execFileSync(process.execPath, [join(modules, "typescript/bin/tsc"), "-p", "tsconfig.json"], options);
	execFileSync(process.execPath, [join(modules, "eslint/bin/eslint.js"), "src", "--max-warnings", "0"], options);
	if (id === "windows-version") {
		execFileSync(process.execPath, [join(modules, "typescript/bin/tsc"), "-p", "tsconfig.build.json",
			"--outDir", join(app, "node_modules/nano-cli-agent/dist")], options);
		checkVersion(target, app);
	}

	verify();
}
