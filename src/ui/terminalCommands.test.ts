import assert from "node:assert/strict";
import { test } from "node:test";

import { commandMatches, parseTerminalCommand } from "./terminalCommands.js";

/** 命令名忽略大小写，参数中的大小写和空白仍可由命令处理器使用 */
function parseNamesAndArguments(): void {
	assert.deepEqual(commandMatches("/PERM"), ["/permissions"]);
	assert.deepEqual(commandMatches("/verify-"), ["/verify-change"]);
	assert.deepEqual(parseTerminalCommand("/verify-change --test Test.test.js -- 修改"), {
		action: "verify", argumentsText: "--test Test.test.js -- 修改",
	});
	assert.deepEqual(parseTerminalCommand(" /PerMISSIONS \"Some Path\"\nSecond "), {
		action: "permissions", argumentsText: "\"Some Path\"\nSecond ",
	});
	assert.deepEqual(parseTerminalCommand("QuIt  "), { action: "exit", argumentsText: "" });
	assert.deepEqual(commandMatches("/RE"), ["/resume", "/rename", "/review"]);
	assert.deepEqual(parseTerminalCommand("/ReSuMe Abc123 "), { action: "resume", argumentsText: "Abc123 " });
	assert.deepEqual(parseTerminalCommand("/ReNaMe 发布 检查"), { action: "rename", argumentsText: "发布 检查" });
	assert.deepEqual(parseTerminalCommand("/new unexpected"), { action: "new", argumentsText: "unexpected" });
	assert.equal(parseTerminalCommand("/STATUS unexpected"), undefined);
	assert.equal(parseTerminalCommand("/constructor"), undefined);
}

void test("parseTerminalCommand 匹配本地命令和别名并保留 arguments 原文", parseNamesAndArguments);
