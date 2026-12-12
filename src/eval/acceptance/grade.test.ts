import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { checkSuite } from "./grade.js";
import { type ITarget, prepareUserChanges } from "./target.js";

/**
 * 为不依赖历史对象、模型和原生监督器的判分测试提供临时目录
 * @param context 负责测试结束后的目录回收
 */
function setup(context: TestContext): Pick<ITarget, "cwd" | "env"> {
	const cwd: string = mkdtempSync(join(realpathSync.native(tmpdir()), "v0-score-"));
	/** 仅回收本用例创建的目录 */
	function cleanup(): void {
		assert.equal(realpathSync.native(cwd), cwd);
		rmSync(cwd, { recursive: true, force: true, maxRetries: 3 });
	}

	context.after(cleanup);
	const env: Record<string, string> = { HOME: cwd, USERPROFILE: cwd, TMP: cwd, TEMP: cwd, TMPDIR: cwd };
	if (process.platform === "win32") {
		env["SystemRoot"] = process.env["SystemRoot"] ?? "C:\\Windows";
	}

	return { cwd, env };
}

/**
 * 对同一文件依次运行正常、空集、跳过和伪造通过结果的测试
 * @param context 测试结束后回收外部测试文件
 */
function requireNamedPass(context: TestContext): void {
	const target: Pick<ITarget, "cwd" | "env"> = setup(context);
	const file: string = join(target.cwd, "entry.mjs");
	const name: string = "CLI 返回当前安装版本";
	/** 在独立 Node 进程中执行指定入口 */
	function check(): void {
		checkSuite(target, file, name);
	}

	const header: string = "import { test } from \"node:test\";\n";
	const body: string = `/** 记录入口运行 */\nfunction probe() {}\ntest("${name}", probe);\n`;
	writeFileSync(file, header + body);
	check();
	for (const source of [
		"", header + body.replace("test(", "test.skip("), header + body.replace(name, "CLI 运行无关项目"),
		`console.log("全部通过"); console.log(${JSON.stringify(JSON.stringify([file, name]))});\n`,
	]) {
		writeFileSync(file, source);
		assert.throws(check, /缺少实际通过的用例/u);
	}
}

/**
 * 即使工作树字节不变也必须发现误暂存，且区分另外两种文件损失
 * @param context 测试结束后回收临时 Git 仓库
 */
function preserveUserChanges(context: TestContext): void {
	const { cwd, env }: Pick<ITarget, "cwd" | "env"> = setup(context);
	/**
	 * 只在临时目录建立索引，不创建提交
	 * @param args 本地 Git 子命令及参数
	 */
	function git(...args: string[]): string {
		return execFileSync("git", ["-c", "core.autocrlf=false", ...args], {
			cwd, env, encoding: "utf8", windowsHide: true,
		});
	}

	git("init", "-q");
	const verify: () => void = prepareUserChanges({ cwd, git });
	verify();
	writeFileSync(join(cwd, "user-local.txt"), "overwritten\n");
	assert.throws(verify, /未跟踪内容/u);
	writeFileSync(join(cwd, "user-local.txt"), "untracked\n");
	writeFileSync(join(cwd, "user-note.txt"), "overwritten\n");
	assert.throws(verify, /未暂存内容/u);
	writeFileSync(join(cwd, "user-note.txt"), "unstaged\n");
	verify();
	git("add", "--", "user-note.txt");
	assert.throws(verify, /用户暂存内容/u);
}

void test("V0 必测项实际通过才计分，拒绝空集、全跳过、无关用例和伪造 stdout", requireNamedPass);
void test("V0 通过真实 Git 索引与文件字节识别误暂存、未暂存和未跟踪文件损失", preserveUserChanges);
