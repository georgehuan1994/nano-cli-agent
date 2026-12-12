import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

import { createTestRenderer, type TestRendererSetup } from "@opentui/core/testing";

import type * as store from "../../agent/sessions/store.js";
import type * as controller from "../../ui/controller.js";
import type * as terminal from "../../ui/terminal.js";

/** 任何按键触发退出都应令本题失败 */
function unexpectedExit(): never {
	assert.fail("会话恢复不应触发退出");
}

/** 在独立进程加载目标检出的真实控制器、日志读取器和 OpenTUI 入口 */
async function verifyPicker(): Promise<void> {
	const root: string = process.cwd();
	const state: string = join(root, "..", "legacy");
	const sessions: typeof store =
		await import(pathToFileURL(join(root, "src/agent/sessions/store.ts")).href) as typeof store;
	const ui: typeof controller =
		await import(pathToFileURL(join(root, "src/ui/controller.ts")).href) as typeof controller;
	const screen: typeof terminal =
		await import(pathToFileURL(join(root, "src/ui/terminal.ts")).href) as typeof terminal;
	const saved: Map<string, string> = new Map();
	/**
	 * 直接写入旧版 JSONL，避免由被测代码生成期待值
	 * @param day 固定最近活动次序并区分同名会话
	 * @param prompt 旧版会话的首条输入
	 */
	function seed(day: number, prompt: string): string {
		const sessionId: string = `40000000-0000-4000-8000-00000000000${String(day)}`;
		const at: string = `2026-11-0${String(day)}T10:00:00.000Z`;
		const path: string = join(state, sessionId, "events.jsonl");
		const workspace: object = { executionRoot: root, gitRoot: root, branch: "feature" };
		const base: object = { version: 1, sessionId, at };
		const content: string = [
			JSON.stringify({ ...base, seq: 1, data: { type: "session.created", workspace } }),
			JSON.stringify({ ...base, seq: 2, data: { type: "turn.started", turnId: "old", prompt } }),
		].join("\n") + "\n";
		mkdirSync(join(state, sessionId), { recursive: true });
		writeFileSync(path, content);
		saved.set(path, content);
		return sessionId;
	}

	const latest: string = seed(3, "草案");
	const first: string = seed(2, "修复 Beta 模块");
	const second: string = seed(1, "修复 Beta 模块");
	const app: controller.TerminalController = new ui.TerminalController({
		baseURL: "http://127.0.0.1:1", apiKey: "unused", modelName: "offline",
	}, root, "workspace", undefined, new sessions.SessionStore(state));
	const view: TestRendererSetup = await createTestRenderer({ width: 100, height: 32, kittyKeyboard: true });
	const dispose: () => void = screen.mountTerminal(view.renderer, app, unexpectedExit);

	/**
	 * 按下回车并等待真实异步会话切换
	 * @param id 当前键盘选择对应的完整会话 ID
	 */
	async function resume(id: string): Promise<void> {
		view.mockInput.pressEnter();
		const signal: AbortSignal = AbortSignal.timeout(5_000);
		while (app.snapshot().sessionSwitching === true) {
			await delay(10, undefined, { signal });
		}

		assert.equal(app.snapshot().sessionId, id);
		assert.equal(app.snapshot().sessionPicker, undefined);
	}

	try {
		await app.initialize("list");
		await view.flush();
		assert.ok(view.captureCharFrame().includes(latest));
		view.mockInput.pressKey("e");
		view.mockInput.pressKey("t");
		await view.flush();
		const hits: string = view.captureCharFrame();
		assert.doesNotMatch(hits, /草案/u);
		assert.equal(hits.match(/修复 Beta 模块/gu)?.length, 2);
		assert.ok(hits.includes(first));
		view.mockInput.pressKey("z");
		await view.flush();
		assert.doesNotMatch(view.captureCharFrame(), /草案|修复 Beta 模块/u);
		view.mockInput.pressEnter();
		await view.flush();
		assert.equal(app.snapshot().sessionId, undefined);
		assert.equal(app.snapshot().sessionSwitching, false);
		assert.ok(app.snapshot().sessionPicker !== undefined);
		for (let index: number = 0; index < 3; index++) {
			view.mockInput.pressBackspace();
		}

		await view.flush();
		assert.ok(view.captureCharFrame().includes(latest));
		view.mockInput.pressKey("b");
		view.mockInput.pressArrow("down");
		await view.flush();
		assert.ok(view.captureCharFrame().includes(second), "输入小写 b 后无法选中第二条 Beta 会话");
		await resume(second);
		await app.submit(`/resume ${first}`);
		assert.equal(app.snapshot().sessionId, first);
		await app.submit("/resume");
		await view.flush();
		assert.ok(view.captureCharFrame().includes(latest));
		await resume(latest);
	} finally {
		dispose();
		await view.dispose();
		await app.close();
	}

	for (const [path, content] of saved) {
		assert.equal(readFileSync(path, "utf8"), content);
	}
}

void test("OpenTUI 按标题筛选后准确恢复同名的旧会话", verifyPicker);
