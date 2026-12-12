import assert from "node:assert/strict";
import { test } from "node:test";

import { measureEditText, type TextChunk } from "@opentui/core";

import { diffRows, highlightCode, worktreeLine } from "./terminalDiff.js";
import { type ITerminalTheme, terminalTheme } from "./terminalTheme.js";

const theme: ITerminalTheme = terminalTheme({ defaultBackground: "#101010", defaultForeground: "#f0f0f0" });

/**
 * 拼接单行样式片段供内容与显示列宽断言
 * @param chunks 一次逻辑换行内的样式片段
 */
function plain(chunks: readonly TextChunk[]): string {
	let text: string = "";
	for (const chunk of chunks) {
		text += chunk.text;
	}

	return text;
}

/** 验证行号和符号独立着色，宽字符折行只复用缩进与原语法色 */
function wrapCode(): void {
	const text: string = "+const key = '甲乙丙丁e\u0301👩‍💻壬癸'; // \u001b[31m说明\u202e";
	const rows: TextChunk[][] = diffRows({ kind: "addition", text, newLine: 115 },
		3, "src/code.ts", 28, "unicode", theme);
	assert.ok(rows.length >= 3);
	assert.equal(rows[0]?.[0]?.text, "    115 │ ");
	assert.equal(rows[0][0].fg, theme.diff.add.lineNumber);
	assert.equal(rows[0][1]?.text, "+");
	assert.equal(rows[0][1].fg, theme.diff.add.sign);
	assert.equal(rows[0][2]?.fg, theme.diff.add.keyword);
	let code: string = "";
	let continuedString: boolean = false;
	for (const [index, row] of rows.entries()) {
		const rendered: string = plain(row);
		assert.equal(measureEditText(rendered, { widthMethod: "unicode" }), 28);
		if (index > 0) {
			assert.ok(rendered.startsWith(" ".repeat(11)));
			continuedString ||= row[2]?.fg === theme.diff.add.string;
		}

		for (const token of row) {
			assert.equal(token.bg, theme.diff.add.background);
		}

		code += rendered.slice(11).trimEnd();
	}

	assert.ok(continuedString);
	assert.match(code, /甲乙丙丁e\u0301👩‍💻壬癸/u);
	assert.ok(!code.includes("\u001b") && !code.includes("\u202e"));
	const removed: TextChunk[][] = diffRows({ kind: "deletion", oldLine: 1, text: "-" }, 1, "src/code.ts", 80,
		"unicode", theme);
	assert.equal(plain(removed[0] ?? []), "1   │ -" + " ".repeat(73));
	assert.equal(removed[0]?.at(-1)?.bg, theme.diff.delete.background);
	const clipped: TextChunk[][] = diffRows({ kind: "deletion", oldLine: 1, text: "…" }, 1, "src/code.ts", 80,
		"unicode", theme);
	assert.equal(plain(clipped[0] ?? []).trimEnd(), "1   │ -…");
}

/** 语法预算耗尽和文件类型未知时仍保留全文与真实增删方向 */
function highlightBudget(): void {
	for (const text of ["const a = " + "1".repeat(3000), "const x = 1;".repeat(88)]) {
		const chunks: TextChunk[] = highlightCode(text, "ts", theme.diff.delete);
		assert.equal(chunks.length, 1);
		assert.equal(chunks[0]?.fg, theme.diff.delete.text);
		assert.equal(chunks[0].text, text);
		const preview: TextChunk[][] = diffRows({ kind: "deletion", oldLine: 8, text: "-" + text }, 1, "a.ts",
			80, "unicode", theme, 4);
		assert.equal(preview.length, 4);
		assert.equal(preview[3]?.[2]?.bg, theme.diff.delete.background);
	}

	assert.equal(highlightCode("const a = 1", "a.unknown", theme.diff.context).length, 1);
	const line: string = "const foo = this.#count() + 123; // 备注";
	const colored: TextChunk[] = highlightCode(line, "typescript", theme.diff.context);
	assert.equal(plain(colored), line);
	const colors: Set<TextChunk["fg"]> = new Set();
	for (const chunk of colored) {
		colors.add(chunk.fg);
	}

	for (const color of ["keyword", "method", "operator", "number", "comment"] as const) {
		assert.ok(colors.has(theme.diff.context[color]), color);
	}
}

/** 验证工作树翻行时可见的选中标记不会覆盖底色、语法或用户批注 */
function moveSelection(): void {
	for (const kind of ["addition", "deletion"] as const) {
		const added: boolean = kind === "addition";
		const colors: ITerminalTheme["diff"]["add"] = added ? theme.diff.add : theme.diff.delete;
		const line: TextChunk[] = diffRows({
			kind, text: (added ? "+" : "-") + "const value = 1;", ...(added ? { newLine: 1 } : { oldLine: 1 }),
		}, 1, "code.ts", 78, "unicode", theme)[0] ?? [];
		const selected: TextChunk[] = worktreeLine(line, true, true, theme).chunks;
		const unselected: TextChunk[] = worktreeLine(line, false, true, theme).chunks;
		assert.equal(selected[0]?.bg, theme.selection);
		assert.ok(plain(selected).startsWith("›•"));
		assert.ok(plain(unselected).startsWith(" •"));
		assert.deepEqual(selected.slice(1), unselected.slice(1));
		assert.equal(selected[3]?.fg, colors.sign);
		assert.equal(selected[4]?.fg, colors.keyword);
		assert.equal(selected.at(-1)?.bg, colors.background);
		assert.equal(measureEditText(plain(selected), { widthMethod: "unicode" }), 80);
	}
}

void test("worktreeLine 选中与取消选中保留 diff 的增删和批注标记", moveSelection);
void test("diffRows 按终端列宽折行，保持 Unicode 字素、语法前景与整行背景", wrapCode);
void test("highlightCode 识别常用语法，超长或未知语言退回纯文本并保留 diff 证据", highlightBudget);
