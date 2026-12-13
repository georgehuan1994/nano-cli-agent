import assert from "node:assert/strict";
import { test } from "node:test";

import { type CapturedSpan, TextAttributes } from "@opentui/core";
import { createTestRenderer, type TestRendererSetup } from "@opentui/core/testing";

import type { IFilePreview } from "../agent/sessions/filePreview.js";
import { TerminalFileReader } from "./terminalFileReader.js";
import { type ITerminalTheme, terminalTheme } from "./terminalTheme.js";

const theme: ITerminalTheme = terminalTheme({ defaultBackground: "#0C0C0C", defaultForeground: "#CCCCCC" });
const file: IFilePreview = {
	root: "/project", path: "文档/审阅 结果.md", truncated: true,
	text: "# 文件清单\n\n|语言|内容|\n|---|---|\n|中文|命中 [a.1]|\n\n```ts\nconst value = 24;\n```\n\n" +
		"包含制表符\t和中文的较长段落".repeat(140) + "\n\n|标题|编号|\n|---|---|\n|目标|命中 [A.1]|\n\n" +
		"后续文字\n".repeat(40),
};

/**
 * 接入 OpenTUI 的实际输入分发，收集面板向外请求的所有操作
 * @param fixture 终端测试渲染器
 * @param calls 在测试中核对的操作顺序
 */
function mount(fixture: TestRendererSetup, calls: string[]): TerminalFileReader {
	/** 记录退出请求 */
	function close(): void {
		calls.push("close");
	}

	/** 记录仅由主动刷新引起的请求 */
	function refresh(): void {
		calls.push("refresh");
	}

	/**
	 * 验证显式文件操作携带了读取结果的真实路径
	 * @param action 复制路径或在 VS Code 打开
	 * @param root 已核验的项目目录
	 * @param path 相对于项目的路径
	 */
	function operate(action: "copy" | "open", root: string, path: string): void {
		calls.push(`${action} ${root}/${path}`);
	}

	const reader: TerminalFileReader = new TerminalFileReader(fixture.renderer.root.ctx, theme, {
		close, refresh, file: operate,
	});
	fixture.renderer.root.add(reader.view);
	fixture.renderer.keyInput.on("keypress", reader.key.bind(reader));
	reader.update(fixture.renderer.width, fixture.renderer.height, true);
	reader.loading("文档/审阅 结果.md", false);
	reader.show(file);
	return reader;
}

/**
 * 从真实终端样式中取出对应的片段
 * @param fixture 当前测试终端
 * @param needle 需验证其可见性和样式的内容
 */
function span(fixture: TestRendererSetup, needle: string): CapturedSpan {
	for (const line of fixture.captureSpans().lines) {
		for (const part of line.spans) {
			if (part.text.includes(needle)) {
				return part;
			}
		}
	}

	throw new Error(`未渲染 ${needle}\n${fixture.captureCharFrame()}`);
}

/** 复用正文的标题、表格及代码围栏，并在查找原文时定位不同表格中的匹配 */
async function verifySearch(): Promise<void> {
	const fixture: TestRendererSetup = await createTestRenderer({ width: 58, height: 32, kittyKeyboard: true });
	try {
		const calls: string[] = [];
		const reader: TerminalFileReader = mount(fixture, calls);
		await fixture.flush();
		const frame: string = fixture.captureCharFrame();
		assert.match(frame, /只读 · 文档\/审阅 结果.md/u);
		assert.match(frame, /已截断 · 仅查找已加载 \d+ 行/u);
		assert.match(frame, /中文 +命中 \[a\.1\]/u);
		assert.ok(span(fixture, "文件清单").fg.equals(theme.heading));
		assert.ok(span(fixture, "语言").fg.equals(theme.heading));
		assert.ok(span(fixture, "const").fg.equals(theme.diff.context.keyword));
		fixture.mockInput.pressKey("/");
		reader.appendQuery("命中 [a.1]");
		await fixture.flush();
		assert.match(fixture.captureCharFrame(), /1\/2 {2}\/命中 \[a\.1\]/u);
		assert.ok(span(fixture, "命中 [a.1]").bg.equals(theme.selection));
		fixture.mockInput.pressEnter();
		fixture.mockInput.pressKey("n");
		await fixture.flush();
		for (const [width, height] of [[78, 23], [41, 14], [58, 32]] as const) {
			fixture.resize(width, height);
			reader.update(width, height, true);
			await fixture.flush();
			assert.match(fixture.captureCharFrame(), /2\/2 {2}\/命中 \[a\.1\]/u);
			assert.match(fixture.captureCharFrame(), /Esc 返回/u);
			const hit: CapturedSpan = span(fixture, "命中 [A.1]");
			assert.ok(hit.bg.equals(theme.selection));
			assert.notEqual(hit.attributes & TextAttributes.BOLD, 0);
		}

		fixture.mockInput.pressKey("g");
		reader.loading(file.path, true);
		await fixture.flush();
		assert.doesNotMatch(fixture.captureCharFrame(), /命中/u);
		reader.show({ ...file, text: file.text.replace("目标", "刷新结果") });
		await fixture.flush();
		assert.match(fixture.captureCharFrame(), /刷新结果/u);
		assert.match(fixture.captureCharFrame(), /2\/2 {2}\/命中/u);
		fixture.mockInput.pressKey("n", { shift: true });
		await fixture.flush();
		assert.match(fixture.captureCharFrame(), /1\/2 {2}\/命中/u);
		fixture.mockInput.pressEscape();
		assert.deepEqual(calls, ["refresh", "close"]);
	} finally {
		await fixture.dispose();
	}
}

/** 查找和粘贴期间不向外发送操作，失焦后普通按键及粘贴都不能改变查询 */
async function verifyFocus(): Promise<void> {
	const fixture: TestRendererSetup = await createTestRenderer({ width: 41, height: 14, kittyKeyboard: true });
	try {
		const calls: string[] = [];
		const reader: TerminalFileReader = mount(fixture, calls);
		await fixture.flush();
		fixture.mockInput.pressKey("/");
		await fixture.mockInput.typeText("goyn");
		reader.appendQuery("👩‍💻");
		fixture.mockInput.pressBackspace();
		await fixture.flush();
		assert.match(fixture.captureCharFrame(), /无匹配 {2}\/goyn▏/u);
		reader.update(41, 14, false);
		reader.appendQuery("隐式输入");
		fixture.mockInput.pressEscape();
		fixture.mockInput.pressEnter();
		await fixture.flush();
		assert.doesNotMatch(fixture.captureCharFrame(), /goyn|只读/u);
		reader.update(41, 14, true);
		await fixture.flush();
		assert.match(fixture.captureCharFrame(), /无匹配 {2}\/goyn▏/u);
		fixture.mockInput.pressEscape();
		await fixture.flush();
		assert.doesNotMatch(fixture.captureCharFrame(), /无匹配/u);
		assert.ok(span(fixture, "语言").fg.equals(theme.heading));
		assert.deepEqual(calls, []);
		fixture.mockInput.pressKey("o");
		fixture.mockInput.pressKey("y");
		reader.report("已复制路径");
		await fixture.flush();
		assert.match(fixture.captureCharFrame(), /已复制路径/u);
		assert.deepEqual(calls, ["open /project/文档/审阅 结果.md", "copy /project/文档/审阅 结果.md"]);
	} finally {
		await fixture.dispose();
	}
}

/** 文件切换撤下旧原文、搜索和定位，读取失败或超限不妨碍离开面板 */
async function verifyFailure(): Promise<void> {
	const fixture: TestRendererSetup = await createTestRenderer({ width: 41, height: 14, kittyKeyboard: true });
	try {
		const calls: string[] = [];
		const reader: TerminalFileReader = mount(fixture, calls);
		await fixture.flush();
		fixture.mockInput.pressKey("/");
		reader.appendQuery("后续文字");
		await fixture.flush();
		assert.match(fixture.captureCharFrame(), /1\/40/u);
		reader.loading("拒绝.txt", false);
		await fixture.flush();
		assert.match(fixture.captureCharFrame(), /正在读取/u);
		reader.fail("\x1b[31m无法预览二进制文件\x1b[0m");
		await fixture.flush();
		const frame: string = fixture.captureCharFrame();
		assert.match(frame, /只读 · 拒绝.txt/u);
		assert.match(frame, /无法预览二进制文件/u);
		assert.match(frame, /Esc 返回/u);
		assert.doesNotMatch(frame, /后续文字|文件清单|\[31m/u);
		fixture.mockInput.pressKey("o");
		fixture.mockInput.pressKey("y");
		fixture.mockInput.pressKey("g");
		reader.loading("拒绝.txt", true);
		reader.show({ ...file, path: "拒绝.txt", text: "", truncated: false });
		await fixture.flush();
		assert.match(fixture.captureCharFrame(), /空文件/u);
		assert.doesNotMatch(fixture.captureCharFrame(), /后续文字|已截断/u);
		fixture.mockInput.pressEscape();
		assert.deepEqual(calls, ["refresh", "close"]);
	} finally {
		await fixture.dispose();
	}
}

/** 普通文件保持原文，滚轮与翻页使用同一滚动区，缩放后仍能找到原阅读行 */
async function verifyScrolling(): Promise<void> {
	const fixture: TestRendererSetup = await createTestRenderer({ width: 58, height: 32, kittyKeyboard: true });
	try {
		const reader: TerminalFileReader = mount(fixture, []);
		const rows: string[] = [];
		for (let index: number = 1; index <= 90; index++) {
			rows.push(`第${String(index)}行 **原样显示** ${"长行".repeat(20)}`);
		}

		reader.loading("日志.txt", false);
		reader.show({ ...file, path: "日志.txt", truncated: false, text: rows.join("\n") });
		await fixture.flush();
		assert.match(fixture.captureCharFrame(), /全文 · 已加载 90 行/u);
		assert.match(fixture.captureCharFrame(), /第1行 \*\*原样显示\*\*/u);
		await fixture.mockMouse.scroll(2, 4, "down");
		await fixture.flush();
		assert.doesNotMatch(fixture.captureCharFrame(), /第1行 /u);
		fixture.mockInput.pressKey("\x1b[6~");
		await fixture.flush();
		const frame: string = fixture.captureCharFrame();
		const row: string | undefined = /第\d+行 /u.exec(frame)?.[0];
		assert.ok(row !== undefined && row !== "第2行 ");
		for (const [width, height] of [[78, 23], [41, 14], [58, 32]] as const) {
			fixture.resize(width, height);
			reader.update(width, height, true);
			await fixture.flush();
			assert.ok(fixture.captureCharFrame().includes(row));
		}

		assert.equal(fixture.captureCharFrame(), frame);
		reader.loading("日志.txt", true);
		reader.show({ ...file, path: "日志.txt", truncated: false, text: rows.join("\n") });
		await fixture.flush();
		assert.ok(fixture.captureCharFrame().includes(row));
		fixture.mockInput.pressKey("END");
		await fixture.flush();
		assert.match(fixture.captureCharFrame(), /第90行 /u);
		fixture.mockInput.pressKey("HOME");
		await fixture.flush();
		assert.match(fixture.captureCharFrame(), /第1行 /u);
	} finally {
		await fixture.dispose();
	}
}

/** 同一张长表在常规列与逐条记录之间切换，返回原宽时恢复整屏 */
async function verifyTableAnchor(): Promise<void> {
	const fixture: TestRendererSetup = await createTestRenderer({ width: 58, height: 32, kittyKeyboard: true });
	try {
		const reader: TerminalFileReader = mount(fixture, []);
		const rows: string[] = ["|编号|语言|结果|", "|---|---|---|"];
		for (let index: number = 100; index < 180; index++) {
			rows.push(`|记录${String(index)}|简体中文文档样本|通过全部检查与验证|`);
		}

		reader.loading(file.path, false);
		reader.show({ ...file, text: rows.join("\n") });
		await fixture.flush();
		fixture.mockInput.pressKey("\x1b[6~");
		await fixture.flush();
		const frame: string = fixture.captureCharFrame();
		const top: string | undefined = /记录\d+/u.exec(frame)?.[0];
		assert.ok(top !== undefined && top !== "记录100");
		fixture.resize(41, 14);
		reader.update(41, 14, true);
		await fixture.flush();
		assert.ok(fixture.captureCharFrame().includes(`编号  ${top}`));
		fixture.resize(58, 32);
		reader.update(58, 32, true);
		await fixture.flush();
		assert.equal(fixture.captureCharFrame(), frame);
	} finally {
		await fixture.dispose();
	}
}

void test("TerminalFileReader 查找 Markdown 表格原文并在缩放刷新时保留命中", verifySearch);
void test("TerminalFileReader 隔离按键及粘贴，Esc 取消后恢复排版", verifyFocus);
void test("TerminalFileReader 切换路径清空搜索，读取失败可刷新或 Esc 返回", verifyFailure);
void test("TerminalFileReader 在长行换行后保留位置并支持 Home、End、翻页与滚轮", verifyScrolling);
void test("TerminalFileReader 在窄屏 Markdown 长表切换布局时保留阅读记录", verifyTableAnchor);
