import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";

import type { KeyEvent } from "@opentui/core";
import { createTestRenderer, type TestRendererSetup } from "@opentui/core/testing";

import type { ISessionSummary } from "../agent/sessions/store.js";
import { type ITerminalChoice, TerminalChoicePanel } from "./terminalChoice.js";
import { TerminalSessionPicker } from "./terminalPanels.js";
import { type ITerminalTheme, terminalTheme } from "./terminalTheme.js";

/** 验证会话列表能用键盘筛选标题和浏览已归档记录 */
async function filterSessionTitles(): Promise<void> {
	const fixture: TestRendererSetup = await createTestRenderer({ width: 80, height: 18 });
	const theme: ITerminalTheme = terminalTheme({ defaultBackground: "#101010", defaultForeground: "#F0F0F0" });
	/** 键盘输入筛选和切换视图不能触发鼠标确认 */
	function unexpectedOpen(): never {
		return assert.fail("筛选时不能打开会话");
	}

	const picker: TerminalSessionPicker = new TerminalSessionPicker(fixture.renderer.root.ctx, theme, unexpectedOpen);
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
		picker.resize(16, 80);
		picker.show(items, undefined);
		await fixture.flush();
		assert.equal(selectedId(), "active-first");
		assert.doesNotMatch(fixture.captureCharFrame(), /Archive 第二项/u);

		fixture.mockInput.pressKey("/");
		assert.equal(handled, true);
		assert.equal(picker.addFilterText("👩‍💻"), true);
		fixture.mockInput.pressBackspace();
		assert.equal(selectedId(), "active-first");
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

/** 检查同名会话移动、筛选、临时审批以及重排期间的身份绑定 */
async function navigateSessions(): Promise<void> {
	const fixture: TestRendererSetup = await createTestRenderer({ width: 43, height: 14 });
	const theme: ITerminalTheme = terminalTheme({ defaultBackground: "#101010", defaultForeground: "#F0F0F0" });
	const opened: string[] = [];
	/**
	 * 记录确认操作携带的原始 ID
	 * @param id 经鼠标按下、松开核验的会话
	 */
	function open(id: string): void {
		opened.push(id);
	}

	const picker: TerminalSessionPicker = new TerminalSessionPicker(fixture.renderer.root.ctx, theme, open);
	const first: ISessionSummary = {
		id: "first", title: "同名主题", branch: "main", updatedAt: "2026-12-12T09:00:00.000Z", incomplete: false,
	};
	const second: ISessionSummary = { ...first, id: "second", branch: "dev" };
	/** 读取实时选择，避免跨事件使用旧快照 */
	function selected(): string | undefined {
		return picker.selected?.id;
	}

	fixture.renderer.root.add(picker.view);
	fixture.renderer.keyInput.on("keypress", picker.handleFilterKey.bind(picker));
	try {
		picker.resize(10, 43);
		picker.show([first, second], undefined, first.id);
		await fixture.flush();
		await fixture.mockMouse.scroll(2, 1, "down");
		await fixture.flush();
		assert.match(fixture.captureCharFrame(), /\[当前\] 同名主题.*\n.*main.*\n› 同名主题.*\n.*dev/u);
		assert.equal(selected(), second.id);
		await fixture.mockMouse.drag(2, 1, 2, 4);
		await fixture.mockMouse.pressDown(2, 1);
		picker.show([second, first], undefined, first.id);
		await fixture.flush();
		await fixture.mockMouse.release(2, 1);
		assert.equal(selected(), second.id);
		fixture.mockInput.pressKey("/");
		assert.equal(picker.addFilterText("同名"), true);
		picker.show(undefined, undefined, first.id, true);
		picker.show([first, second], undefined, first.id);
		await fixture.flush();
		assert.match(fixture.captureCharFrame(), /标题筛选 同名▏/u);
		fixture.mockInput.pressEnter();
		assert.equal(selected(), second.id);
		picker.show([first], undefined, first.id);
		await fixture.flush();
		assert.equal(selected(), undefined);
		assert.match(fixture.captureCharFrame(), /重新选择/u);
		assert.deepEqual(opened, []);
		picker.move(1);
		assert.equal(selected(), first.id);
		picker.show(undefined, undefined);
		picker.show([first, second], undefined, first.id);
		await fixture.flush();
		await fixture.mockMouse.click(2, 4);
		assert.deepEqual(opened, [second.id]);
	} finally {
		await fixture.dispose();
	}
}

void test("OpenTUI resume 同名会话按 ID 重排，审批保留筛选，拖出和失效候选不确认", navigateSessions);

/** 验证相同首尾的长路径在窄屏也能分辨，项目候选不会随物理行切换 */
async function navigateProjects(): Promise<void> {
	const fixture: TestRendererSetup = await createTestRenderer({ width: 43, height: 14 });
	const theme: ITerminalTheme = terminalTheme({ defaultBackground: "#ffffff", defaultForeground: "#111111" });
	const opened: string[] = [];
	const alpha: string = resolve("long-shared-prefix-in-workspace", "alpha",
		"a-very-long-name-for-the-checkout", "demo");
	const beta: string = resolve("long-shared-prefix-in-workspace", "beta", "a-very-long-name-for-the-checkout", "demo");
	const panel: ITerminalChoice = { id: "recent", title: "最近项目", projectRoot: alpha, options: [alpha, beta] };
	/**
	 * 记录完整项目面板及选择位置
	 * @param id 面板标识
	 * @param index 最新候选数组中的项目位置
	 */
	function open(id: string, index: number): void {
		opened.push(`${id}-${String(index)}`);
	}

	const picker: TerminalChoicePanel = new TerminalChoicePanel(fixture.renderer.root.ctx, theme, open);
	fixture.renderer.root.add(picker.view);
	try {
		picker.resize(8, 43);
		picker.show(panel);
		picker.move(1);
		await fixture.flush();
		assert.match(fixture.captureCharFrame(), /\[当前\] demo.*\n.*alpha.*\n› demo.*\n.*beta/u);
		await fixture.mockMouse.drag(2, 1, 2, 4);
		await fixture.mockMouse.pressDown(2, 1);
		picker.show({ ...panel, options: [beta, alpha] });
		await fixture.flush();
		await fixture.mockMouse.release(2, 1);
		assert.equal(picker.selected, 0);
		picker.show(undefined, true);
		picker.show(panel);
		assert.equal(picker.selected, 1);
		picker.show({ ...panel, options: [alpha] });
		assert.equal(picker.selected, -1);
		assert.deepEqual(opened, []);
		picker.show(undefined);
		picker.show(panel);
		assert.equal(picker.selected, 0);
		await fixture.flush();
		await fixture.mockMouse.click(3, 4);
		assert.deepEqual(opened, ["recent-1"]);
	} finally {
		await fixture.dispose();
	}
}

void test("OpenTUI projects 区分同名长路径，重排、临时审批和取消不误开项目", navigateProjects);
