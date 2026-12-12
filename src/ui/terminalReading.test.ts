import assert from "node:assert/strict";
import { test } from "node:test";

import { CliRenderEvents, type Renderable, t } from "@opentui/core";
import { createTestRenderer, type TestRendererSetup } from "@opentui/core/testing";

import type { ITerminalState, TTerminalMessage } from "./controller.js";
import { terminalTheme } from "./terminalTheme.js";
import { TerminalTranscript } from "./terminalTranscript.js";

/**
 * 在真实 OpenTUI 帧结束时更新阅读位置，避免用模拟尺寸推断换行
 * @param fixture 本次用例的内存终端
 */
function attach(fixture: TestRendererSetup): TerminalTranscript {
	const transcript: TerminalTranscript = new TerminalTranscript(fixture.renderer.root.ctx,
		terminalTheme({ defaultBackground: "#101010", defaultForeground: "#eeeeee" }), t`历史对话`);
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

void test("OpenTUI 离底后跨三种宽度重排、展开旧步骤并收到退出码时保留原文，吸顶不进入选区", keepReading);
void test("OpenTUI 最后一行可见时隐藏回底，拖出与失焦不激活，点击后恢复 streaming 跟随", clickLatest);
