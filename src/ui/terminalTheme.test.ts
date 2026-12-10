import assert from "node:assert/strict";
import { test } from "node:test";

import { RGBA } from "@opentui/core";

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

void test("terminalTheme 跟随浅色终端并处理 OSC 色板缺失", verifyTerminalPalette);
