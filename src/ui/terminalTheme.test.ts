import assert from "node:assert/strict";
import { test } from "node:test";

import { RGBA, TextAttributes } from "@opentui/core";

import { type ITerminalTheme, terminalTheme } from "./terminalTheme.js";

/** 验证上游浅色板的混合参数和无法探测时的回退样式 */
function verifyTerminalPalette(): void {
	const light: ITerminalTheme = terminalTheme({ defaultBackground: "#FAFAFA", defaultForeground: "#181818" });
	assert.equal(light.background.intent, "default");
	assert.ok(light.composer.equals(RGBA.fromHex("#F0F0F0")));
	assert.ok(light.prompt.equals(RGBA.fromHex("#F5F5F5")));
	assert.ok(light.shortcuts.equals(RGBA.fromHex("#EDEDED")));
	assert.ok(light.selection.equals(RGBA.fromHex("#A4CDFB")));
	const fallback: ITerminalTheme = terminalTheme();
	assert.equal(fallback.composer.intent, "default");
	assert.ok(fallback.prompt.equals(RGBA.fromHex("#444444")));
	assert.equal(fallback.composerRule?.equals(RGBA.fromHex("#808080")), true);
}

/** 对照研究样本，区分提问、草稿、选中、提示、代码和操作语义 */
function verifyDarkPalette(): void {
	const theme: ITerminalTheme = terminalTheme({ defaultBackground: "#0C0C0C", defaultForeground: "#CCCCCC" });
	assert.equal(theme.text.intent, "default");
	assert.ok(theme.prompt.equals(RGBA.fromHex("#323232")));
	assert.ok(theme.composer.equals(RGBA.fromHex("#292929")));
	assert.ok(theme.quiet.equals(RGBA.fromHex("#171717")));
	assert.ok(theme.selection.equals(RGBA.fromHex("#63A8F8")));
	assert.ok(theme.heading.equals(RGBA.fromHex("#F9E2AF")));
	assert.ok(theme.strong.equals(RGBA.fromHex("#F38BA8")));
	assert.ok(theme.code.equals(RGBA.fromHex("#A6E3A1")));
	assert.ok(theme.link.equals(RGBA.fromHex("#89B4FA")));
	assert.ok(theme.bullet.equals(RGBA.fromHex("#94E2D5")));
	assert.ok(!theme.error.equals(theme.deletion));
	assert.ok(theme.diff.add.background.equals(RGBA.fromHex("#213A2B")));
	assert.ok(theme.diff.delete.background.equals(RGBA.fromHex("#4A221D")));
}

/**
 * 从交给 OpenTUI 的最终八位颜色回算相对亮度
 * @param color 已量化的前景或背景
 */
function luminance(color: RGBA): number {
	/**
	 * 将 sRGB 值转为线性光强
	 * @param channel 八位通道
	 */
	function linear(channel: number): number {
		const unit: number = channel / 255;
		return unit <= 0.04045 ? unit / 12.92 : ((unit + 0.055) / 1.055) ** 2.4;
	}

	const [r, g, b]: ReturnType<RGBA["toInts"]> = color.toInts();
	return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

/**
 * 按每种文字实际覆盖的底色验收
 * @param background 最终绘制的底色
 * @param foregrounds 在该底色上显示的语义前景
 */
function assertContrast(background: RGBA, ...foregrounds: RGBA[]): void {
	const base: number = luminance(background);
	for (const color of foregrounds) {
		const light: number = luminance(color);
		const contrast: number = (Math.max(base, light) + 0.05) / (Math.min(base, light) + 0.05);
		assert.ok(contrast >= 4.5, JSON.stringify({ fg: color.toInts(), bg: background.toInts(), contrast }));
	}
}

/** 低对比宿主仍需按实际画布、选中和差异行重新校色 */
function verifyContrast(): void {
	for (const level of ["rgb", "ansi256"] as const) {
		for (const defaultBackground of ["#0C0C0C", "#FAFAFA", "#777777", "#9FCDFB"]) {
			const theme: ITerminalTheme = terminalTheme({ defaultBackground, defaultForeground: "#CCCCCC" }, level);
			const intent: string = level === "rgb" ? "rgb" : "indexed";
			assert.equal(theme.heading.intent, intent);
			assert.equal(theme.selection.intent, intent);
			assert.equal(theme.diff.add.background.intent, intent);
			assert.equal(theme.diff.delete.keyword.intent, intent);
			assertContrast(theme.background, theme.text, theme.muted, theme.accent, theme.welcomeFill, theme.heading,
				theme.strong, theme.link, theme.code, theme.bullet, theme.addition, theme.deletion, theme.error);
			assertContrast(theme.composer, theme.composerText, theme.composerMarker, theme.composerHint);
			assertContrast(theme.prompt, theme.promptText);
			assertContrast(theme.quiet, theme.quietText);
			assertContrast(theme.selection, theme.selectionText);
			for (const row of Object.values(theme.diff)) {
				assertContrast(row.background, row.text, row.lineNumber, row.sign, row.keyword, row.string, row.number,
					row.comment, row.method, row.type, row.operator);
			}
		}
	}
}

/** 低色和无色终端保留默认色，焦点依靠反显和实际文字 */
function verifyMonochrome(): void {
	for (const level of ["ansi16", "unknown"] as const) {
		const theme: ITerminalTheme = terminalTheme({ defaultBackground: "#FAFAFA", defaultForeground: "#181818" }, level);
		assert.equal(theme.selectionAttributes & TextAttributes.INVERSE, TextAttributes.INVERSE);
		for (const color of [theme.prompt, theme.composer, theme.quiet, theme.selection, theme.error, theme.deletion,
			theme.code, theme.link, theme.diff.add.background, theme.diff.delete.keyword]) {
			assert.equal(color.intent, "default");
		}
	}
}

void test("terminalTheme 跟随浅色终端并处理 OSC 色板缺失", verifyTerminalPalette);
void test("terminalTheme 保留 Codex 深底样本的层次并区分删除与错误", verifyDarkPalette);
void test("terminalTheme 真彩和 ANSI 256 量化后的正文、输入与 diff 对比度均达 4.5", verifyContrast);
void test("terminalTheme 在 ANSI 16 和无色模式保留反显选中及宿主色", verifyMonochrome);
