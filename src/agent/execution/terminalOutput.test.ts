import assert from "node:assert/strict";
import { test } from "node:test";

import { type ITerminalSubscription, TerminalOutput } from "./terminalOutput.js";
import type { TTerminalEvent } from "./types.js";

/** 验证 VT 回放只保留最近的原始字节，界面释放后仍可重新连接 */
function retainBoundedReplay(): void {
	const output: TerminalOutput = new TerminalOutput();
	const capacity: number = 256 * 1024;
	const oversized: Uint8Array = new Uint8Array(capacity + 2).fill(0x61);
	oversized.set([0xff, 0x00, 0x41, 0x42, 0x43], 0);
	const events: TTerminalEvent[] = [];

	/**
	 * 记录从原始通道交付的事件
	 * @param event 终端输出或关闭通知
	 */
	function record(event: TTerminalEvent): void {
		events.push(event);
	}

	output.append(oversized);
	output.append(Uint8Array.of(0x1b, 0x5b));
	const first: ITerminalSubscription | undefined = output.attach(record);
	assert.ok(first !== undefined);
	assert.equal(output.attach(record), undefined);

	const replay: TTerminalEvent | undefined = events.at(0);
	assert.ok(replay?.type === "output");
	assert.equal(replay.bytes.length, capacity);
	assert.equal(replay.bytes[0], 0x43);
	assert.deepEqual(replay.bytes.slice(-2), Uint8Array.of(0x1b, 0x5b));

	first.detach();
	assert.ok(first.signal.aborted);
	const next: ITerminalSubscription | undefined = output.attach(record);
	assert.ok(next !== undefined);
	// 重复调用旧连接的 detach 不会影响已附加的新连接
	first.detach();
	const live: Uint8Array = Uint8Array.of(0x6d);
	output.append(live);
	live.fill(0);
	assert.deepEqual(events.at(-1), { type: "output", bytes: Uint8Array.of(0x6d) });
	assert.ok(!next.signal.aborted);

	output.close();
	output.close();
	assert.deepEqual(events.at(-1), { type: "closed" });
	assert.equal(events.length, 4);
	assert.ok(next.signal.aborted);
	assert.equal(output.attach(record), undefined);
}

void test("TerminalOutput 保留有界 VT 字节并在关闭时清除当前连接", retainBoundedReplay);
