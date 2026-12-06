import assert from "node:assert/strict";
import { Writable } from "node:stream";
import { test, type TestContext } from "node:test";

import { createSuiteProgress, type ISuiteProgress } from "./progress.js";

/**
 * 提供指定宽度的终端并保存每次写入的内容
 * @param chunks 保存进度输出的数组
 * @param columns 终端可用列数
 */
function captureStream(chunks: string[], columns: number = 80): Writable & Pick<NodeJS.WriteStream, "columns"> {
	/**
	 * 收集刷新帧或最终状态行
	 * @param chunk 本次写入的内容
	 * @param encoding Node 指定的编码
	 * @param done 通知流完成本次写入
	 */
	function write(chunk: string | Uint8Array, encoding: BufferEncoding, done: () => void): void {
		chunks.push(String(chunk));
		done();
	}

	return Object.assign(new Writable({ write }), { columns });
}

/**
 * 核对初始进度、按实际耗时计算的剩余时间以及完成行
 * @param context 提供独立的计时器 mock
 */
function testInteractiveProgress(context: TestContext): void {
	const chunks: string[] = [];
	let time: number = 0;
	/** 提供本条测试的单调时钟 */
	function now(): number {
		return time;
	}

	context.mock.method(performance, "now", now);
	const progress: ISuiteProgress = createSuiteProgress("agent-multiturn", 2, captureStream(chunks), true);
	assert.match(chunks.join(""), /agent-multiturn ░+ 0% \| ETA -- \| 0\/2$/u);
	time = 3000;
	progress.advance();
	assert.match(chunks.join(""), /agent-multiturn █+░+ 50% \| ETA 3s \| 1\/2$/u);
	time = 5000;
	progress.advance();
	assert.match(chunks.join(""), /agent-multiturn █+ 100% \| ETA 0s \| 2\/2$/u);
	assert.ok(!chunks.join("").includes("\n"));
	progress.finish("reports/run.json");
	assert.match(chunks.at(-1) ?? "", /^agent-multiturn █+ 100% \| ETA 0s \| 2\/2 {2}完成 {2}reports\/run\.json\n$/u);
}

void test("TTY 进度原地刷新，ETA 根据已完成用例计算并在结束时换行", testInteractiveProgress);

/** 验证普通日志只写最终状态，失败的用例不计入已完成数 */
function testPlainFailure(): void {
	const chunks: string[] = [];
	const progress: ISuiteProgress = createSuiteProgress("shell-tools", 4, captureStream(chunks), false);
	progress.advance();
	assert.equal(chunks.length, 0);
	progress.finish("reports/partial.json", true);
	progress.finish("reports/partial.json", true);
	assert.equal(chunks.length, 1);
	assert.match(chunks[0] ?? "", /^shell-tools █+░+ 25% \| ETA -- \| 1\/4 {2}失败 {2}reports\/partial\.json\n$/u);
}

void test("非 TTY 失败时只保留一行已完成进度与报告路径", testPlainFailure);

/** 检查窄终端刷新和报告尚未创建时的失败提示 */
function testNarrowFailure(): void {
	const chunks: string[] = [];
	const progress: ISuiteProgress = createSuiteProgress("shell-tools", 3, captureStream(chunks, 10), true);
	assert.equal(chunks.join(""), "\u001b[1G\u001b[2K0/3");
	progress.finish(undefined, true);
	assert.equal(chunks.at(-1), "shell-tools ░ 0% | ETA -- | 0/3  失败\n");
}

void test("窄 TTY 保留计数，缺少报告路径时也能结束失败行", testNarrowFailure);
