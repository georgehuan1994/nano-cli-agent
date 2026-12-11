import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { appendInputHistory, readInputHistory } from "./inputHistory.js";

const historyFile: string = ".nano-cli-agent-history.jsonl";

/**
 * 在独立的 CLI 启动目录中运行历史测试
 * @param run 使用临时历史文件的测试逻辑
 */
function withTempHistory(run: () => void): void {
	const previousDirectory: string = process.cwd();
	const directory: string = mkdtempSync(join(tmpdir(), "nano-cli-agent-history-"));
	try {
		process.chdir(directory);
		run();
	} finally {
		process.chdir(previousDirectory);
		rmSync(directory, { recursive: true, force: true });
	}
}

/** 验证重复输入移动到末尾且只写一行 */
function checkRepeatedInput(): void {
	appendInputHistory("first");
	appendInputHistory("second");
	appendInputHistory("first");

	assert.equal(readFileSync(historyFile, "utf8"), "\"second\"\n\"first\"\n");
	assert.deepEqual(readInputHistory(), ["second", "first"]);
}

/** 验证旧文件按最后出现的顺序去重并在下次提交时整理 */
function checkExistingHistory(): void {
	writeFileSync(historyFile, "\"first\"\n\"second\"\n\"first\"\n");
	assert.deepEqual(readInputHistory(), ["second", "first"]);

	appendInputHistory("third");
	assert.equal(readFileSync(historyFile, "utf8"), "\"second\"\n\"first\"\n\"third\"\n");
}

/** 在临时目录中验证重复提交 */
function testRepeatedInput(): void {
	withTempHistory(checkRepeatedInput);
}

/** 在临时目录中验证已有重复记录 */
function testExistingHistory(): void {
	withTempHistory(checkExistingHistory);
}

/** 验证不同 checkout 的输入历史保存在各自的执行根 */
function testWorkspaceHistory(): void {
	const first: string = mkdtempSync(join(tmpdir(), "nano-cli-history-a-"));
	const second: string = mkdtempSync(join(tmpdir(), "nano-cli-history-b-"));
	try {
		appendInputHistory("任务 1", first);
		appendInputHistory("任务 2", second);
		appendInputHistory("任务 3", first);
		appendInputHistory("任务 1", first);
		assert.deepEqual(readInputHistory(first), ["任务 3", "任务 1"]);
		assert.deepEqual(readInputHistory(second), ["任务 2"]);
	} finally {
		rmSync(first, { recursive: true, force: true });
		rmSync(second, { recursive: true, force: true });
	}
}

void test("appendInputHistory 再次提交相同输入时移到末尾且只保存一条", testRepeatedInput);
void test("readInputHistory 按最后出现的位置去重并在下次提交时整理旧文件", testExistingHistory);
void test("appendInputHistory 根据显式执行根隔离两个 checkout", testWorkspaceHistory);
