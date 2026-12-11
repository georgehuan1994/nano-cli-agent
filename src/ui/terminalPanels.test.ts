import assert from "node:assert/strict";
import { test } from "node:test";

import type { KeyEvent } from "@opentui/core";
import { createTestRenderer, type TestRendererSetup } from "@opentui/core/testing";

import type { ISessionSummary } from "../agent/sessions/store.js";
import { TerminalSessionPicker } from "./terminalPanels.js";
import { type ITerminalTheme, terminalTheme } from "./terminalTheme.js";

/** 验证会话列表能用键盘筛选标题和浏览已归档记录 */
async function filterSessionTitles(): Promise<void> {
	const fixture: TestRendererSetup = await createTestRenderer({ width: 80, height: 18 });
	const theme: ITerminalTheme = terminalTheme({ defaultBackground: "#101010", defaultForeground: "#F0F0F0" });
	const picker: TerminalSessionPicker = new TerminalSessionPicker(fixture.renderer.root.ctx, theme);
	const items: readonly ISessionSummary[] = [
		{ id: "active-first", title: "Active 第一项", updatedAt: "2026-12-11T09:00:00.000Z", incomplete: false },
		{ id: "active-second", title: "Active 第二项", updatedAt: "2026-12-11T08:00:00.000Z", incomplete: false },
		{ id: "old", title: "Archive 第二项", updatedAt: "2026-12-10T08:00:00.000Z", incomplete: false, archived: true },
	];
	let handled: boolean = false;
	/**
	 * 只记录会话选择器已消费的键位
	 * @param key 终端实际解析出的测试按键
	 */
	function handleKey(key: KeyEvent): void {
		handled = picker.handleFilterKey(key);
	}

	/** 每次断言时重新读取按键之后的选择结果 */
	function selectedId(): string | undefined {
		return picker.selected?.id;
	}

	fixture.renderer.root.add(picker.view);
	fixture.renderer.keyInput.on("keypress", handleKey);
	try {
		picker.resize(16);
		picker.show(items, undefined);
		await fixture.flush();
		assert.equal(selectedId(), "active-first");
		assert.doesNotMatch(fixture.captureCharFrame(), /Archive 第二项/u);

		fixture.mockInput.pressKey("/");
		assert.equal(handled, true);
		assert.equal(picker.addFilterText("第二 项"), true);
		assert.equal(selectedId(), undefined);
		fixture.mockInput.pressBackspace();
		fixture.mockInput.pressBackspace();
		assert.equal(picker.addFilterText("项"), true);
		assert.equal(selectedId(), "active-second");
		fixture.mockInput.pressEnter();
		assert.equal(handled, true);
		fixture.mockInput.pressKey("a");
		assert.equal(handled, true);
		assert.equal(selectedId(), "old");
		await fixture.flush();
		assert.match(fixture.captureCharFrame(), /已归档.*第二项/u);
		assert.match(fixture.captureCharFrame(), /U 取消归档/u);

		picker.show(undefined, undefined);
		picker.show(items, undefined);
		assert.equal(selectedId(), "active-first");
	} finally {
		await fixture.dispose();
	}
}

void test("OpenTUI resume 通过键盘筛选标题并切换归档视图", filterSessionTitles);
