import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { parseWriteScope, resolveWorkspaceRoot } from "./interactiveOptions.js";

/** 验证只接受显式的交互写入范围选项 */
function acceptsWriteScope(): void {
	assert.equal(parseWriteScope([]), "workspace");
	assert.equal(parseWriteScope(["--write-scope", "workspace"]), "workspace");
	assert.equal(parseWriteScope(["--write-scope", "host"]), "host");
	const invalid: string[][] = [
		["--write-scope"],
		["--write-scope", "system"],
		["--unknown", "host"],
		["--write-scope", "workspace", "--write-scope", "host"],
	];
	for (const args of invalid) {
		/** 触发非法参数验证 */
		function parseInvalid(): void {
			parseWriteScope(args);
		}

		assert.throws(parseInvalid, /--write-scope workspace\|host/u);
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

void test("交互 CLI 的 --write-scope 默认 workspace 并校验显式参数", acceptsWriteScope);
void test("CLI 从 junction 或 symlink 的子目录启动时使用真实子目录", resolvesStartupDirectory);
