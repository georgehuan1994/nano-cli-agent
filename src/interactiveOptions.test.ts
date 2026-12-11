import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { test } from "node:test";

import { parseInteractiveOptions, resolveWorkspaceRoot } from "./interactiveOptions.js";

/** 验证只接受显式的交互写入范围选项 */
function acceptsWriteScope(): void {
	assert.deepEqual(parseInteractiveOptions([]), { writeScope: "workspace" });
	assert.deepEqual(parseInteractiveOptions(["--write-scope", "workspace"]), { writeScope: "workspace" });
	assert.deepEqual(parseInteractiveOptions(["--write-scope", "host"]), { writeScope: "host" });
	const invalid: string[][] = [
		["--write-scope"],
		["--write-scope", "system"],
		["--unknown", "host"],
		["--write-scope", "workspace", "--write-scope", "host"],
	];
	for (const args of invalid) {
		/** 触发非法参数验证 */
		function parseInvalid(): void {
			parseInteractiveOptions(args);
		}

		assert.throws(parseInvalid, /--write-scope workspace\|host/u);
	}
}

/** 会话列表和确切 ID 都能与新进程的写入范围同时解析 */
function acceptsResumeTarget(): void {
	const id: string = "40000000-0000-4000-8000-000000000001";
	assert.deepEqual(parseInteractiveOptions(["resume"]), { writeScope: "workspace", resume: "list" });
	assert.deepEqual(parseInteractiveOptions(["--write-scope", "host", "resume", id]), {
		writeScope: "host", resume: { id },
	});
	assert.deepEqual(parseInteractiveOptions(["resume", id, "--write-scope", "host"]), {
		writeScope: "host", resume: { id },
	});
	for (const args of [["resume", ""], ["resume", "--unknown"], ["resume", "two ids"], ["resume", id, id]]) {
		/** 触发会话恢复参数校验 */
		function parseInvalid(): void {
			parseInteractiveOptions(args);
		}

		assert.throws(parseInvalid, /resume \[id\]/u);
	}
}

/** 验证通过目录链接启动时使用真实子目录作为工作区 */
function resolvesStartupDirectory(): void {
	const fixture: string = mkdtempSync(join(tmpdir(), "nano-cli-workspace-"));
	try {
		const destination: string = join(fixture, "target");
		const child: string = join(destination, "subdirectory");
		const alias: string = join(fixture, "alias");
		mkdirSync(child, { recursive: true });
		symlinkSync(destination, alias, process.platform === "win32" ? "junction" : "dir");
		assert.equal(resolveWorkspaceRoot(join(alias, "subdirectory")), realpathSync.native(child));
	} finally {
		rmSync(fixture, { recursive: true, force: true });
	}
}

/** 核对工作区选项与恢复、模型和离线诊断入口的组合 */
function acceptsWorkspaceAndDoctor(): void {
	assert.deepEqual(parseInteractiveOptions(["-C", "仓库 甲", "resume", "saved", "--profile", "Cloud"]), {
		writeScope: "workspace", directory: "仓库 甲", resume: { id: "saved" }, profile: "Cloud",
	});
	assert.deepEqual(parseInteractiveOptions(["--check-gateway", "doctor", "-C", ".", "--profile", "cloud"]), {
		writeScope: "workspace", directory: ".", doctor: { checkGateway: true }, profile: "cloud",
	});
	assert.deepEqual(parseInteractiveOptions(["doctor"]), { writeScope: "workspace", doctor: { checkGateway: false } });
	for (const args of [["-C"], ["-C", "one", "-C", "two"], ["--profile", "--check-gateway", "doctor"],
		["--check-gateway", "resume"], ["doctor", "extra"], ["doctor", "--write-scope", "host"]]) {
		assert.throws(parseInteractiveOptions.bind(undefined, args), /用法/u);
	}
}

/** 验证解析带空格的相对执行根时不改变原调用目录 */
function resolvesWorkspaceArgument(): void {
	const current: string = process.cwd();
	const fixture: string = mkdtempSync(join(current, ".nca-workspace-option-"));
	try {
		const target: string = join(fixture, "开发 仓库");
		const file: string = join(fixture, "file");
		mkdirSync(target);
		writeFileSync(file, "");
		const directory: string | undefined = parseInteractiveOptions(["-C", relative(current, target)]).directory;
		assert.ok(directory !== undefined);
		assert.equal(resolveWorkspaceRoot(directory), realpathSync.native(target));
		assert.throws(resolveWorkspaceRoot.bind(undefined, file), /工作区必须是可访问的目录/u);
		assert.equal(process.cwd(), current);
	} finally {
		rmSync(fixture, { recursive: true, force: true });
	}
}

void test("交互 CLI 的 --write-scope 默认 workspace 并校验显式参数", acceptsWriteScope);
void test("交互 CLI 的 resume 可打开会话列表或定位一个完整 ID", acceptsResumeTarget);
void test("CLI 从 junction 或 symlink 的子目录启动时使用真实子目录", resolvesStartupDirectory);
void test("CLI 的 -C 与 resume、--profile 和 doctor 可组合并拒绝冲突参数", acceptsWorkspaceAndDoctor);
void test("resolveWorkspaceRoot 从原调用目录解析含空格路径并拒绝文件", resolvesWorkspaceArgument);
