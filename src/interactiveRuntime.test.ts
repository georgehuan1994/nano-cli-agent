import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { interactiveRuntimeArguments, validateInteractiveNode } from "./interactiveRuntime.js";

/** 校验交互式 TUI 仅使用支持范围内的 Node.js */
function versionCheck(): void {
	validateInteractiveNode("26.4.0");
	validateInteractiveNode("26.15.0");
	for (const version of ["24.19.0", "26.3.9", "27.0.0", "26"]) {
		/** 运行不兼容的版本检查 */
		function validate(): void {
			validateInteractiveNode(version);
		}

		assert.throws(validate, /26\.4\.0/u);
	}
}

/** 验证源码与构建启动复用同一 CLI 参数，源码附带固定的 tsx */
function restartArguments(): void {
	const flags: string[] = ["--write-scope", "host"];
	const source: URL = new URL("./cli.ts", import.meta.url);
	const output: URL = new URL("../dist/cli.js", import.meta.url);
	assert.deepEqual(interactiveRuntimeArguments(source, flags), [
		"--experimental-ffi", "--import", import.meta.resolve("tsx"), fileURLToPath(source), ...flags,
	]);
	assert.deepEqual(interactiveRuntimeArguments(output, flags), [
		"--experimental-ffi", fileURLToPath(output), ...flags,
	]);
}

void test("交互 TUI 接受 Node.js 26.4 及以上的 26.x", versionCheck);
void test("FFI 重启分别配置 tsx 源码入口和已编译 CLI", restartArguments);
