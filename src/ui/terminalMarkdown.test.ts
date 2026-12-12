import assert from "node:assert/strict";
import { test } from "node:test";

import {
	type CapturedSpan, MarkdownRenderable, RenderableEvents, type SyntaxStyle, TextAttributes,
} from "@opentui/core";
import { createTestRenderer, setRendererCapabilities, type TestRendererSetup } from "@opentui/core/testing";

import { terminalMarkdownOptions, terminalMarkdownStyle } from "./terminalMarkdown.js";
import { type ITerminalTheme, terminalTheme } from "./terminalTheme.js";

const dark: ITerminalTheme = terminalTheme({ defaultBackground: "#0C0C0C", defaultForeground: "#CCCCCC" });

/**
 * 按对话区的样式和原生资源生命周期渲染真实 Markdown
 * @param fixture 本次测试的终端
 * @param theme 宿主色板
 * @param content 初始文本
 * @param streaming 当前是否仍在接收正文片段
 */
function mount(
	fixture: TestRendererSetup, theme: ITerminalTheme, content: string, streaming: boolean = false,
): MarkdownRenderable {
	const style: SyntaxStyle = terminalMarkdownStyle(fixture.renderer.root.ctx, theme);
	const view: MarkdownRenderable = new MarkdownRenderable(fixture.renderer.root.ctx, {
		...terminalMarkdownOptions(fixture.renderer.root.ctx, style, theme),
		content, streaming, width: "100%", flexShrink: 0,
	});
	view.once(RenderableEvents.DESTROYED, style.destroy.bind(style));
	fixture.renderer.root.add(view);
	return view;
}

/**
 * 从终端实际提交的样式段中查找文字，允许相邻同色段合并
 * @param fixture 当前渲染终端
 * @param text 目标片段
 */
function span(fixture: TestRendererSetup, text: string): CapturedSpan {
	for (const line of fixture.captureSpans().lines) {
		for (const part of line.spans) {
			if (part.text.includes(text)) {
				return part;
			}
		}
	}

	throw new Error(`找不到样式片段 ${text}\n${fixture.captureCharFrame()}`);
}

/** 把标题、强调、链接目标、表格分隔线和围栏从中间分片送入，定稿与一次性渲染一致 */
async function verifyStreaming(): Promise<void> {
	const fixture: TestRendererSetup = await createTestRenderer({ width: 76, height: 23 });
	const fragments: string[] = [
		"##", "# 本阶段交付\n\n**已完", "成** 正文 [PR #18](https://", "example.invalid/18)\n\n- 第一项 `a.ts`\n",
		"- 第二项\n\n> 引用\n\n|模块|内容|\n|--", "-|---|\n|补丁|已写入|\n|界面|可用|\n\n``",
		"`ts\nconst msg = '你好';\n", "\nrun(msg);\n`", "``",
	];
	try {
		const live: MarkdownRenderable = mount(fixture, dark, "", true);
		for (const part of fragments) {
			live.content += part;
			await fixture.flush();
		}

		live.streaming = false;
		await fixture.flush();
		const frame: string = fixture.captureCharFrame();
		const styles: ReturnType<TestRendererSetup["captureSpans"]> = fixture.captureSpans();
		assert.match(frame, /### 本阶段交付/u);
		assert.ok(span(fixture, "本阶段交付").fg.equals(dark.heading));
		assert.ok(span(fixture, "已完成").fg.equals(dark.strong));
		assert.ok(span(fixture, "正文").fg.equals(dark.text));
		assert.ok(span(fixture, "- ").fg.equals(dark.bullet));
		assert.ok(span(fixture, "第一项").fg.equals(dark.text));
		assert.ok(span(fixture, "a.ts").fg.equals(dark.code));
		assert.ok(span(fixture, "PR #18").fg.equals(dark.link));
		assert.ok(span(fixture, "引用").fg.equals(dark.muted));
		assert.ok(span(fixture, "模块").fg.equals(dark.heading));
		assert.ok(span(fixture, "const").fg.equals(dark.diff.context.keyword));
		assert.ok(span(fixture, "'你好'").fg.equals(dark.diff.context.string));
		assert.ok(span(fixture, "run").fg.equals(dark.diff.context.method));
		assert.match(frame, /const msg = '你好'; *\n *\nrun\(msg\);/u);
		assert.match(frame, /模块 +内容 *\n补丁 +已写入 *\n界面 +可用/u);

		live.destroyRecursively();
		mount(fixture, dark, fragments.join(""));
		await fixture.flush();
		assert.equal(fixture.captureCharFrame(), frame);
		assert.deepEqual(fixture.captureSpans().lines, styles.lines);
	} finally {
		await fixture.dispose();
	}
}

/** 逐级比较标题和内联样式，终端没有颜色或斜体也保留可读前缀和定位目标 */
async function verifyHeadingStyles(): Promise<void> {
	const fixture: TestRendererSetup = await createTestRenderer({ width: 76, height: 23 });
	const content: string = "# 一级\n\n## 二级\n\n### 三级\n\n#### 四级\n\n##### 五级\n\n###### 六级\n\n" +
		"**强调** 与 `代码` 和 [路径](<src/目录 with spaces.ts:17>)\n\n[src/a.ts:8](src/a.ts:8)\n\n" +
		"|状态|路径|\n|---|---|\n|完成|index.ts|";
	const light: ITerminalTheme = terminalTheme({ defaultBackground: "#FAFAFA", defaultForeground: "#181818" });
	const indexed: ITerminalTheme = terminalTheme({
		defaultBackground: "#0C0C0C", defaultForeground: "#CCCCCC",
	}, "ansi256");
	try {
		for (const theme of [
			light, indexed, terminalTheme(undefined, "ansi16"), terminalTheme(undefined, "unknown"), terminalTheme(),
		]) {
			const view: MarkdownRenderable = mount(fixture, theme, content);
			await fixture.flush();
			const frame: string = fixture.captureCharFrame();
			assert.match(frame, /路径 \(src\/目录 with spaces\.ts:17\)/u);
			assert.equal(frame.match(/src\/a\.ts:8/gu)?.length, 1);
			assert.doesNotMatch(frame, /[┌┐└┘─│]/u);
			const labels: string[] = ["一级", "二级", "三级", "四级", "五级", "六级"];
			const { BOLD, ITALIC, UNDERLINE }: typeof TextAttributes = TextAttributes;
			const attributes: number[] = [BOLD | UNDERLINE, BOLD, BOLD | ITALIC, ITALIC, ITALIC, ITALIC];
			for (const [index, label] of labels.entries()) {
				assert.ok(frame.includes("#".repeat(index + 1) + " " + label));
				const title: CapturedSpan = span(fixture, label);
				assert.ok(title.fg.equals(theme.heading));
				assert.equal(title.attributes, attributes[index]);
			}

			assert.equal(span(fixture, "强调").attributes, BOLD);
			assert.equal(span(fixture, "路径").attributes, UNDERLINE);
			assert.equal(span(fixture, "状态").attributes, BOLD);
			view.destroyRecursively();
		}
	} finally {
		await fixture.dispose();
	}
}

/** 原生超链接隐藏 URL 时仍能直接核对本地路径，混合强调不产生两个路径 */
async function verifyLinkTargets(): Promise<void> {
	const fixture: TestRendererSetup = await createTestRenderer({ width: 76, height: 23 });
	setRendererCapabilities(fixture.renderer, { hyperlinks: true });
	try {
		mount(fixture, dark, "[**测试**用例](<C:/目录 with spaces/read.ts:17>)\n\n[定位](index.ts:8:3)\n\n" +
			"[src/main.ts](src/main.ts) 与 [PR #18](https://example.invalid/18)");
		await fixture.flush();
		const frame: string = fixture.captureCharFrame();
		assert.match(frame, /测试用例 \(C:\/目录 with spaces\/read\.ts:17\)/u);
		assert.equal(frame.match(/read\.ts:17/gu)?.length, 1);
		assert.ok(span(fixture, "index.ts:8:3").fg.equals(dark.code));
		assert.ok(span(fixture, "定位").fg.equals(dark.link));
		assert.equal(span(fixture, "定位").attributes, TextAttributes.UNDERLINE);
		assert.equal(frame.match(/src\/main\.ts/gu)?.length, 1);
		assert.match(frame, /PR #18/u);
		assert.doesNotMatch(frame, /https:/u);
	} finally {
		await fixture.dispose();
	}
}

/**
 * 用鼠标跨行选中当前可见表格，读取终端实际复制的内容
 * @param fixture 只包含一张表格的终端
 * @param width 当前终端的宽度
 */
async function copyTable(fixture: TestRendererSetup, width: number): Promise<string> {
	const lastRow: number = fixture.captureCharFrame().trimEnd().split("\n").length - 1;
	await fixture.mockMouse.drag(0, 0, width - 1, lastRow);
	await fixture.flush();
	const copy: string = fixture.renderer.getSelection()?.getSelectedText() ?? "";
	fixture.renderer.clearSelection();
	return copy;
}

/** 真实窗口缩放与同宽流式更新后，长字段只展示和复制当前布局 */
async function verifyResponsiveTable(): Promise<void> {
	const fixture: TestRendererSetup = await createTestRenderer({ width: 146, height: 35 });
	const path: string = "src/目录 with spaces/really-long-name.ts:17";
	const description: string = "长中文说明要保留定位信息，正常显示组合字符 é 和开发者 👩‍💻";
	const table: string = `|状态|路径|内容|\n|---|---|---|\n|失败|\`${path}\`|${description}|\n`;
	try {
		const view: MarkdownRenderable = mount(fixture, dark, table, true);
		await fixture.flush();
		assert.equal(fixture.captureCharFrame().trimEnd().split("\n").length, 2);
		const copy: string = `状态\t路径\t内容\n失败\t${path}\t${description}`;
		assert.equal(await copyTable(fixture, 146), copy);

		fixture.resize(39, 14);
		await fixture.flush();
		assert.match(fixture.captureCharFrame(), /状态 +失败 *\n路径 +src/u);
		assert.ok(span(fixture, "状态").fg.equals(dark.heading));
		assert.ok(span(fixture, "src/目录").fg.equals(dark.code));
		const fields: string = `状态  失败\n路径  ${path}\n内容  ${description}`;
		assert.equal(await copyTable(fixture, 39), fields);
		view.content += "|正常|index.ts|可用|\n";
		await fixture.flush();
		assert.equal(await copyTable(fixture, 39), fields + "\n\n状态  正常\n路径  index.ts\n内容  可用");

		fixture.resize(146, 35);
		await fixture.flush();
		assert.equal(await copyTable(fixture, 146), copy + "\n正常\tindex.ts\t可用");

		fixture.resize(76, 23);
		view.content += `|警告|${path.repeat(3)}|${description.repeat(3)}|\n`;
		await fixture.flush();
		assert.match(fixture.captureCharFrame(), /状态 +警告 *\n路径 +src/u);
	} finally {
		await fixture.dispose();
	}
}

/** 宽屏自然段保持行长，围栏代码与未知语言都能使用完整列宽 */
async function verifyProseWidth(): Promise<void> {
	const fixture: TestRendererSetup = await createTestRenderer({ width: 116, height: 32 });
	const prose: string = "文".repeat(52);
	const code: string = "x".repeat(104);
	try {
		mount(fixture, dark, `${prose}\n\n\`\`\`other\n${code}\n\`\`\``);
		await fixture.flush();
		const frame: string = fixture.captureCharFrame();
		assert.ok(!frame.includes(prose));
		assert.ok(frame.includes(code));
		assert.ok(span(fixture, code).fg.equals(dark.diff.context.text));
	} finally {
		await fixture.dispose();
	}
}

void test("Markdown 标题、列表、表格与围栏分片送入后与一次性正文同帧同色", verifyStreaming);
void test("Markdown 的 H1 至 H6 与链接在浅色、ANSI 和无色终端保留语义", verifyHeadingStyles);
void test("Markdown 原生 hyperlinks 保留本地路径和行号且不重复同名目标", verifyLinkTargets);
void test("Markdown 表格按实际列宽转为字段，鼠标复制保留 CJK、emoji 与完整路径", verifyResponsiveTable);
void test("Markdown 宽屏自然段限宽并为未知语言 code 保留完整正文", verifyProseWidth);
