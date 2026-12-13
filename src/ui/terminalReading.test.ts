import assert from "node:assert/strict";
import { test } from "node:test";

import { CliRenderEvents, type Renderable, t } from "@opentui/core";
import { createTestRenderer, setRendererCapabilities, type TestRendererSetup } from "@opentui/core/testing";

import type { ITerminalState, TTerminalMessage } from "./controller.js";
import { terminalTheme } from "./terminalTheme.js";
import { TerminalTranscript } from "./terminalTranscript.js";

/**
 * 在真实 OpenTUI 帧结束时更新阅读位置，避免用模拟尺寸推断换行
 * @param fixture 本次用例的内存终端
 * @param openFile 接收点击确认后的路径
 */
function attach(fixture: TestRendererSetup, openFile?: (path: string) => void): TerminalTranscript {
	const transcript: TerminalTranscript = new TerminalTranscript(fixture.renderer.root.ctx,
		terminalTheme({ defaultBackground: "#101010", defaultForeground: "#eeeeee" }), t`历史对话`, openFile);
	fixture.renderer.root.add(transcript.root);
	fixture.renderer.on(CliRenderEvents.FRAME, transcript.refreshReading.bind(transcript));
	return transcript;
}

/**
 * 构造本地消息及其对应的流式状态
 * @param messages 已有记录
 * @param streamingText 本次新增的流式文本
 */
function snapshot(messages: readonly TTerminalMessage[], streamingText?: string): ITerminalState {
	return {
		messages, streamingText, workspaceRoot: "E:\\测试", model: "test-model", scope: "workspace",
		projectInstructions: "", executionAvailable: true, jobs: [], usage: undefined, contextWindow: undefined,
		approval: undefined, permissionStatus: undefined, exitRequested: false,
	};
}

/** 让每行在宽屏与窄屏中有不同折行数，便于核对视口内的原始内容 */
function longAnswer(): string {
	const lines: string[] = [];
	for (let index: number = 0; index < 80; index++) {
		lines.push(`片段 ${String(index).padStart(2, "0")} 中文段落 💼 ${"value ".repeat(8)}`);
	}

	return lines.join("\n");
}

/** 检查正文重排、历史工具展开和后台结算都不打断离底阅读 */
async function keepReading(): Promise<void> {
	const fixture: TestRendererSetup = await createTestRenderer({ width: 120, height: 32 });
	const transcript: TerminalTranscript = attach(fixture);
	const question: TTerminalMessage = { id: 1, role: "user", content: "核对中文\n标题" };
	const tool: TTerminalMessage = {
		id: 2, role: "tool", name: "execCommand", status: "已启动", input: "verify",
		target: "启动校验".repeat(8), detail: { label: "输出", content: "详情\n".repeat(25) },
	};
	const answer: TTerminalMessage = { id: 3, role: "assistant", content: longAnswer() };
	const messages: TTerminalMessage[] = [question, tool, answer];
	try {
		transcript.update(snapshot(messages));
		await fixture.flush();
		const row: Renderable | undefined = transcript.view.findDescendantById("conversation-3");
		assert.ok(row);
		transcript.view.scrollBy(row.screenY - transcript.view.viewport.screenY + 22);
		await fixture.flush();
		const header: Renderable | undefined = transcript.root.findDescendantById("conversation-prompt");
		assert.equal(header?.visible, true);
		assert.equal(header.selectable, false);
		assert.equal(transcript.view.findDescendantById("conversation-prompt"), undefined);
		const sizes: readonly [number, number][] = [[80, 23], [43, 14], [120, 32]];
		for (const [width, height] of sizes) {
			transcript.resize(width);
			fixture.resize(width, height);
			await fixture.flush();
			const frame: string = fixture.captureCharFrame();
			assert.match(frame, /核对中文 标题\s*\n片段 22/u);
			assert.match(frame, /回到底部/u);
			assert.doesNotMatch(frame, /新活动/u);
		}

		transcript.toggleLatestTurnDetails();
		await fixture.flush();
		assert.match(fixture.captureCharFrame(), /核对中文 标题\s*\n片段 22/u);
		assert.doesNotMatch(fixture.captureCharFrame(), /新活动/u);
		const settled: TTerminalMessage = { ...tool, status: "失败", exitCode: 127 };
		transcript.update(snapshot([question, settled, answer]));
		await fixture.flush();
		assert.match(fixture.captureCharFrame(), /新活动/u);
		transcript.update(snapshot([question, settled, answer], "新增正文"));
		await fixture.flush();
		assert.match(fixture.captureCharFrame(), /核对中文 标题\s*\n片段 22/u);
		assert.doesNotMatch(fixture.captureCharFrame(), /新增正文/u);
		assert.equal(question.content, "核对中文\n标题");
		assert.equal(messages.length, 3);

		transcript.view.scrollTo(0);
		await fixture.flush();
		assert.equal(header.visible, false);
	} finally {
		await fixture.dispose();
	}
}

/** 连续折行的单段正文用于验证按原文列定位，不依赖恰好对齐的换行 */
function wrappedAnswer(): TTerminalMessage {
	const parts: string[] = ["[文档](docs/test.md)\n\n"];
	for (let index: number = 0; index < 1000; index++) {
		parts.push(`行${String(index).padStart(4, "0")} `);
	}

	return { role: "assistant", id: 1, content: parts.join("") };
}

/** 模拟开关并排预览和极窄窗口，原文列不能每轮都向上一行漂移 */
async function keepWrappedColumn(): Promise<void> {
	const fixture: TestRendererSetup = await createTestRenderer({ width: 116, height: 26 });
	const transcript: TerminalTranscript = attach(fixture);
	try {
		transcript.update(snapshot([wrappedAnswer()]));
		await fixture.flush();
		transcript.view.scrollBy(-1, "viewport");
		await fixture.flush();
		const original: string = fixture.captureCharFrame();
		for (const [width, height] of [[57, 26], [116, 26], [57, 26], [39, 9], [116, 26]] as const) {
			transcript.resize(width);
			fixture.resize(width, height);
			await fixture.flush();
			if (width === 116) {
				assert.equal(fixture.captureCharFrame(), original);
			}
		}

		transcript.view.scrollBy(-6);
		await fixture.flush();
		const moved: string = fixture.captureCharFrame();
		assert.notEqual(moved, original);
		transcript.resize(57);
		fixture.resize(57, 26);
		await fixture.flush();
		transcript.resize(116);
		fixture.resize(116, 26);
		await fixture.flush();
		assert.equal(fixture.captureCharFrame(), moved);

		// 窗口临时容下全部内容时，OpenTUI 会将偏移裁到零并切换到贴底
		transcript.resize(116);
		fixture.resize(116, 110);
		await fixture.flush();
		assert.equal(transcript.view.scrollTop, 0);
		transcript.resize(116);
		fixture.resize(116, 26);
		await fixture.flush();
		assert.equal(fixture.captureCharFrame(), moved);

		// 布局尚未提交时又主动滚动，不得以先前的定位覆盖用户选择
		transcript.resize(57);
		fixture.resize(57, 26);
		transcript.view.scrollTo(0);
		await fixture.flush();
		assert.match(fixture.captureCharFrame(), /^历史对话/u);
	} finally {
		await fixture.dispose();
	}
}

/** 单面板阅读时对话隐藏，后台新消息不应改变返回后的第一行 */
async function keepHiddenConversation(): Promise<void> {
	const fixture: TestRendererSetup = await createTestRenderer({ width: 76, height: 17 });
	const transcript: TerminalTranscript = attach(fixture);
	const answer: TTerminalMessage = wrappedAnswer();
	try {
		transcript.update(snapshot([answer]));
		await fixture.flush();
		transcript.view.scrollBy(-1, "viewport");
		await fixture.flush();
		const first: string | undefined = fixture.captureCharFrame().split("\n")[0];
		assert.equal(first?.includes("行"), true);
		transcript.root.visible = false;
		await fixture.flush();
		transcript.update(snapshot([answer, { id: 2, role: "assistant", content: "后台结算" }]));
		await fixture.flush();
		transcript.root.visible = true;
		await fixture.flush();
		assert.equal(fixture.captureCharFrame().split("\n")[0], first);
		assert.match(fixture.captureCharFrame(), /新活动/u);
		transcript.scrollToBottom();
		await fixture.flush();
		assert.match(fixture.captureCharFrame(), /后台结算/u);
	} finally {
		await fixture.dispose();
	}
}

/** 普通点击回底后继续跟随，拖选、过期坐标和失焦点击均无效 */
async function clickLatest(): Promise<void> {
	const fixture: TestRendererSetup = await createTestRenderer({ width: 43, height: 14 });
	const transcript: TerminalTranscript = attach(fixture);
	const messages: readonly TTerminalMessage[] = [{ id: 1, role: "user", content: "跟随测试" }];
	const answer: string = longAnswer();
	try {
		transcript.update(snapshot(messages, answer));
		await fixture.flush();
		const link: Renderable | undefined = transcript.root.findDescendantById("conversation-latest");
		assert.ok(link);
		assert.equal(link.visible, false);
		transcript.view.scrollBy(-1);
		await fixture.flush();
		assert.equal(link.visible, false);
		transcript.view.scrollTo(20);
		await fixture.flush();
		assert.equal(link.visible, true);
		transcript.update(snapshot(messages, answer + "\n追加第一条"));
		await fixture.flush();
		assert.match(fixture.captureCharFrame(), /新活动 · ↓ 回到底部/u);
		const x: number = link.screenX + 2;
		const y: number = link.screenY;
		await fixture.mockMouse.drag(x, y, x, y - 2);
		await fixture.flush();
		assert.equal(link.visible, true);
		await fixture.mockMouse.pressDown(x, y);
		transcript.setInteractive(false);
		await fixture.flush();
		assert.doesNotMatch(fixture.captureCharFrame(), /Ctrl\+End/u);
		transcript.setInteractive(true);
		await fixture.flush();
		await fixture.mockMouse.release(x, y);
		assert.equal(link.visible, true);
		await fixture.mockMouse.click(x, y);
		await fixture.flush();
		assert.equal(link.visible, false);
		assert.match(fixture.captureCharFrame(), /追加第一条/u);
		transcript.update(snapshot(messages, answer + "\n追加第一条\n追加第二条"));
		await fixture.flush();
		assert.match(fixture.captureCharFrame(), /追加第二条/u);
		assert.doesNotMatch(fixture.captureCharFrame(), /新活动|回到底部/u);
	} finally {
		await fixture.dispose();
	}
}

/** Markdown 索引只收录助手实际解析的链接，正文替换和清空不能留下旧目标 */
async function fileLinks(): Promise<void> {
	const fixture: TestRendererSetup = await createTestRenderer({ width: 80, height: 23 });
	const transcript: TerminalTranscript = attach(fixture);
	const messages: readonly TTerminalMessage[] = [
		{ id: 1, role: "user", content: "[用户](private.md)" },
		{ id: 2, role: "assistant", content: "[旧](旧.md) [重复](src/index.ts:17:4)" },
		{
			id: 3, role: "assistant", content: "## [**文档**](<docs/参考 手册.md#简介>)\n\n" +
				"- [代码](src/index.ts#L21) 及 [图例](assets/图%20例%23A.txt)\n" +
				"- [盘符](file:///E:/demo/a.md) [绝对](/tmp/说明.md) [链接](https://example.test)\n\n" +
				"`[行内](inline.md)` [当前页](#sec) [网络](//server/doc) [邮件](mailto:x@y) [损坏](x%xy)\n\n" +
				"```md\n[围栏](fake.md)\n```\n\n|状态|说明|\n|---|---|\n|完成|[表格](表格.md)|",
		},
	];
	try {
		transcript.update(snapshot(messages, "[流式](stream.md)\n"));
		await fixture.flush();
		assert.deepEqual(transcript.fileLinks(), [
			"stream.md", "docs/参考 手册.md", "src/index.ts", "assets/图 例#A.txt",
			"E:/demo/a.md", "/tmp/说明.md", "表格.md", "旧.md",
		]);
		transcript.update(snapshot([{ id: 3, role: "assistant", content: "[新](新.md)" }]));
		await fixture.flush();
		assert.deepEqual(transcript.fileLinks(), ["新.md"]);
		transcript.update(snapshot([]));
		assert.deepEqual(transcript.fileLinks(), []);
	} finally {
		await fixture.dispose();
	}
}

/** 切换宿主超链接能力后，检查标签、路径和表格坐标及跨帧点击归属 */
async function clickFileLinks(): Promise<void> {
	for (const hyperlinks of [false, true]) {
		const fixture: TestRendererSetup = await createTestRenderer({ width: 80, height: 23 });
		setRendererCapabilities(fixture.renderer, { hyperlinks });
		const opened: string[] = [];
		const transcript: TerminalTranscript = attach(fixture, opened.push.bind(opened));
		const message: TTerminalMessage = {
			id: 1, role: "assistant", content: "[甲](a.md) [乙](<docs/中文 名.md>)\n\n" +
				"[外链](https://example.test)\n\n|入口|状态|\n|---|---|\n|[表格](表格.md)|通过|",
		};
		try {
			transcript.update(snapshot([message]));
			await fixture.flush();
			const row: Renderable | undefined = transcript.view.findDescendantById("conversation-1");
			assert.ok(row);
			const y: number = row.screenY;
			assert.deepEqual(transcript.fileLinks(), ["a.md", "docs/中文 名.md", "表格.md"]);
			await fixture.mockMouse.click(1, y);
			await fixture.mockMouse.click(10, y);
			await fixture.mockMouse.click(16, y);
			await fixture.mockMouse.click(1, y + 2);
			await fixture.mockMouse.click(1, y + 5);
			assert.deepEqual(opened, ["a.md", "docs/中文 名.md", "docs/中文 名.md", "表格.md"]);

			await fixture.mockMouse.drag(0, y, 8, y);
			await fixture.mockMouse.pressDown(0, y);
			await fixture.mockMouse.release(10, y);
			await fixture.mockMouse.pressDown(0, y);
			transcript.setInteractive(false);
			transcript.setInteractive(true);
			await fixture.mockMouse.release(0, y);
			await fixture.mockMouse.pressDown(0, y);
			transcript.update(snapshot([{ ...message, content: "[甲](b.md)" }]));
			await fixture.flush();
			await fixture.mockMouse.release(0, y);
			assert.equal(opened.length, 4);
			await fixture.mockMouse.click(0, y);
			assert.equal(opened.at(-1), "b.md");
		} finally {
			await fixture.dispose();
		}
	}
}

void test("OpenTUI 离底后跨三种宽度重排、展开旧步骤并收到退出码时保留原文，吸顶不进入选区", keepReading);
void test("OpenTUI 反复进入并排和窄屏后保留原文列，主动滚动优先", keepWrappedColumn);
void test("OpenTUI 单面板隐藏期间收到后台消息，返回仍在同一行", keepHiddenConversation);
void test("OpenTUI 最后一行可见时隐藏回底，拖出与失焦不激活，点击后恢复 streaming 跟随", clickLatest);
void test("Markdown 按助手答复从新到旧提取当前文件链接，去重并排除代码和外部 URL", fileLinks);
void test("OpenTUI 有无 OSC 8 均可点击正文与表格链接，拖选、失焦与目标变化不打开文件", clickFileLinks);
