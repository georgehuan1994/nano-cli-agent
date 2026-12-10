import assert from "node:assert/strict";
import { test } from "node:test";

import { BoxRenderable, measureEditText, type Renderable, RGBA, TextareaRenderable } from "@opentui/core";
import { createTestRenderer, type TestRendererSetup } from "@opentui/core/testing";

import type { ITerminalState } from "./controller.js";
import { type ITerminalTheme, terminalTheme } from "./terminalTheme.js";
import { shortenTerminalPath, TerminalWelcome, type TWelcomeAction } from "./terminalWelcome.js";

const metrics: Parameters<typeof measureEditText>[1] = { widthMethod: "unicode" };

/** 保留能完整显示的路径，过滤换行及终端控制序列 */
function preservesSingleLinePath(): void {
	const expected: string = "E:\\项目\\Nano Agent";
	const decorated: string = "E:\\项目\\Nano\x1b[31m\nAgent";
	const budget: number = measureEditText(expected, metrics);
	assert.equal(shortenTerminalPath(decorated, budget, metrics.widthMethod), expected);
	assert.equal(shortenTerminalPath(expected, 0, metrics.widthMethod), "");
}

/** 路径缩写按 terminal cells 计宽，并完整保留末尾的 emoji 字形 */
function elidesPathAtGraphemeBoundaries(): void {
	const input: string = "E:\\一个很长的中文项目路径\\nca-👩🏽‍💻";
	const budget: number = 10;
	const shortened: string = shortenTerminalPath(input, budget, metrics.widthMethod);
	assert.equal(shortened, "E:\\…nca-👩🏽‍💻");
	assert.equal(measureEditText(shortened, metrics), budget);
}

/**
 * 避免布局夹具在检查鼠标之外的操作时发起任何真实命令
 * @param action 欢迎页操作名称
 */
function unexpectedAction(action: TWelcomeAction): void {
	assert.fail(`Unexpected welcome action: ${action}`);
}

/** 用真实 OpenTUI 帧验证宽屏字标及缩窄后的会话和输入框 */
async function renderWelcomeBanner(): Promise<void> {
	const fixture: TestRendererSetup = await createTestRenderer({ width: 120, height: 32 });
	const theme: ITerminalTheme = terminalTheme({ defaultBackground: "#101010", defaultForeground: "#F0F0F0" });
	const layout: BoxRenderable = new BoxRenderable(fixture.renderer.root.ctx, {
		width: 96, height: "100%", flexDirection: "column", alignItems: "stretch",
	});
	const welcome: TerminalWelcome = new TerminalWelcome(fixture.renderer.root.ctx, theme, unexpectedAction);
	const editor: TextareaRenderable = new TextareaRenderable(fixture.renderer.root.ctx, {
		height: 3, width: "100%", flexShrink: 0, textColor: theme.text, backgroundColor: theme.composer,
	});
	const state: ITerminalState = {
		messages: [], liveTools: [], streamingText: undefined, model: "fixture-model", reasoningEffort: "medium",
		workspaceRoot: "E:\\项目目录\\nano-agent", scope: "workspace", gitWorkspace: { branch: "main" },
		gatewayConfigured: true, projectInstructions: "未发现", executionAvailable: true, jobs: [],
		usage: undefined, contextWindow: undefined, approval: undefined, permissionStatus: undefined, exitRequested: false,
	};
	const draft: string = "保留的编辑草稿";
	layout.add(welcome.root);
	layout.add(editor);
	fixture.renderer.root.add(layout);
	editor.setText(draft);
	editor.cursorOffset = 4;
	editor.focus();
	welcome.resize(96, 32);
	welcome.update(state);
	try {
		await fixture.flush();
		const wide: string = fixture.captureCharFrame();
		const wordmark: Renderable | undefined = fixture.renderer.root.findDescendantById("welcome-wordmark");
		assert.ok(wordmark?.visible === true && wordmark.height >= 6);
		assert.match(wide, /Welcome to Nano Agent/u);
		assert.match(wide, /Command-line Interface/u);
		assert.match(wide, /[┌╭]/u);
		assert.match(wide, /[┐╮]/u);
		assert.match(wide, /[└╰]/u);
		assert.match(wide, /[┘╯]/u);
		assert.match(wide, /█│/u);
		assert.match(wide, /^ +└┘ +└┘/mu);
		assert.match(wide, /fixture-model/u);
		assert.match(wide, /Git\s+main/u);

		const fill: RGBA = RGBA.fromHex("#64A3C5");
		let filledCells: number = 0;
		let separateOutline: boolean = false;
		for (const line of fixture.captureSpans().lines) {
			for (const span of line.spans) {
				if (span.fg.equals(fill)) {
					filledCells += span.text.match(/█/gu)?.length ?? 0;
				} else {
					separateOutline ||= /└┘/u.test(span.text);
				}
			}
		}

		assert.ok(filledCells >= 100, `Expected a substantial #64A3C5 fill, captured ${String(filledCells)} cells`);
		assert.ok(separateOutline, "Expected a distinct foreground for the outline");

		fixture.resize(80, 24);
		layout.width = 76;
		welcome.resize(76, 24);
		await fixture.flush();
		const standard: string = fixture.captureCharFrame();
		assert.equal(wordmark.visible, true);
		assert.match(standard, /Welcome to Nano Agent/u);
		assert.match(standard, /Command-line Interface[ ]+│/u);
		assert.match(standard, /└───.*───┘/u);

		fixture.resize(43, 14);
		layout.width = 39;
		welcome.resize(39, 14);
		await fixture.flush();
		const narrow: string = fixture.captureCharFrame();
		assert.equal(wordmark.visible, false);
		assert.doesNotMatch(narrow, /Welcome to Nano Agent|Command-line Interface|█/u);
		assert.match(narrow, />_ Nano CLI Agent/u);
		assert.match(narrow, /fixture-model/u);
		assert.match(narrow, /E:\\项目目录\\nano-agent/u);
		assert.match(narrow, /workspace/u);
		assert.match(narrow, /\/resume/u);
		assert.match(narrow, /保留的编辑草稿/u);
		assert.equal(editor.plainText, draft);
		assert.equal(editor.cursorOffset, 4);
		assert.ok(editor.focused);
	} finally {
		await fixture.dispose();
	}
}

/** 禁用终端颜色时沿用正文前景色绘制字标 */
function usesDefaultForegroundWithoutColor(): void {
	const noColor: ITerminalTheme = terminalTheme({ defaultBackground: "#101010", defaultForeground: "#F0F0F0" },
		"unknown");
	assert.ok(noColor.welcomeFill.equals(noColor.text));
}

void test("shortenTerminalPath 在列宽充足时保留工作目录并过滤 ANSI 控制序列", preservesSingleLinePath);
void test("shortenTerminalPath 按 terminal cells 截断 CJK 并保留完整 emoji", elidesPathAtGraphemeBoundaries);
void test("OpenTUI 在宽屏绘制 NANO AGENT 字标，窄屏保留状态和编辑草稿", renderWelcomeBanner);
void test("terminalTheme 禁用颜色时给欢迎字标使用正文前景色", usesDefaultForegroundWithoutColor);
