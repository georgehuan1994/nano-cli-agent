import assert from "node:assert/strict";
import { test } from "node:test";

import type { KeyEvent } from "@opentui/core";
import { createTestRenderer, type TestRendererSetup } from "@opentui/core/testing";

import type { IFileReferencePreview } from "../agent/sessions/fileReferences.js";
import { TerminalFilePicker } from "./terminalFilePicker.js";
import { type ITerminalTheme, terminalTheme } from "./terminalTheme.js";

interface IDeferredPreview {
	/** 在测试允许运行完成前保持等待 */
	readonly promise: Promise<IFileReferencePreview>;
	/** 用给定正文完成这次读取 */
	readonly complete: (preview: IFileReferencePreview) => void;
}

/** 预览夹具必须先注册 promise 回调再发送结果 */
function unexpectedCompletion(): never {
	return assert.fail("Expected a registered preview callback");
}

/** 允许测试单独控制一次预览的完成时机 */
function deferredPreview(): IDeferredPreview {
	let complete: IDeferredPreview["complete"] = unexpectedCompletion;
	/**
	 * 保留完成读取的回调以模拟迟到值
	 * @param resolve 登记预览成功值
	 */
	function hold(resolve: IDeferredPreview["complete"]): void {
		complete = resolve;
	}

	const promise: Promise<IFileReferencePreview> = new Promise(hold);
	return { promise, complete };
}

/** 搜索结果和待插入预览同屏展示，且较早启动的预览不能覆盖新选择 */
async function previewSelectionBeforeInserting(): Promise<void> {
	const fixture: TestRendererSetup = await createTestRenderer({ width: 72, height: 12 });
	const theme: ITerminalTheme = terminalTheme({ defaultBackground: "#101010", defaultForeground: "#F0F0F0" });
	const paths: readonly string[] = ["src/第一份.ts", "src/第二份.ts"];
	const first: IDeferredPreview = deferredPreview();
	const second: IDeferredPreview = deferredPreview();
	const requested: Map<string, AbortSignal> = new Map();
	let inserted: string | undefined;

	/** 提供可以同时显示的两个工作区文件 */
	function fileReferencePaths(): Promise<readonly string[]> {
		return Promise.resolve(paths);
	}

	/**
	 * 单独控制每次预览的结束时机以模拟迟到值
	 * @param path 此次选中的工作区相对路径
	 * @param signal 本次预览的取消信号
	 */
	function previewFileReference(path: string, signal: AbortSignal): Promise<IFileReferencePreview> {
		requested.set(path, signal);
		return path === paths[0] ? first.promise : second.promise;
	}

	const picker: TerminalFilePicker = new TerminalFilePicker(fixture.renderer.root.ctx, theme, {
		fileReferencePaths, previewFileReference,
	});

	/**
	 * 捕获已准备好的引用，不依赖会话或模型调用
	 * @param key 由测试终端解析的按键
	 */
	function handleKey(key: KeyEvent): void {
		inserted = picker.handleKey(key);
	}

	fixture.renderer.root.add(picker.view);
	fixture.renderer.keyInput.on("keypress", handleKey);
	try {
		picker.resize(8);
		picker.open();
		await fixture.flush();
		const loading: string = fixture.captureCharFrame();
		assert.match(loading, /› src\/第一份\.ts/u);
		assert.match(loading, /src\/第二份\.ts/u);
		assert.match(loading, /正在读取预览/u);
		fixture.mockInput.pressEnter();
		assert.equal(inserted, undefined);

		fixture.mockInput.pressArrow("down");
		assert.equal(requested.get("src/第一份.ts")?.aborted, true);
		assert.equal(requested.get("src/第二份.ts")?.aborted, false);
		const reference: string = "@\"src/第二份.ts\":L1-L2";
		second.complete({ reference, lines: ["1  第二份预览", "2  可引用的第二行"], truncated: false });
		first.complete({ reference: "@\"src/第一份.ts\":L1-L1", lines: ["1  已过期的预览"], truncated: false });
		await fixture.flush();
		const result: string = fixture.captureCharFrame();
		assert.match(result, /src\/第一份\.ts/u);
		assert.match(result, /› src\/第二份\.ts/u);
		assert.match(result, /预览 · 1 {2}第二份预览/u);
		assert.match(result, /Enter 插入 L1–L2/u);
		assert.doesNotMatch(result, /已过期的预览/u);

		picker.resize(4);
		await fixture.flush();
		const compact: string = fixture.captureCharFrame();
		assert.match(compact, /› src\/第二份\.ts/u);
		assert.match(compact, /第二份预览/u);
		assert.match(compact, /部分预览/u);
		fixture.mockInput.pressEnter();
		assert.equal(inserted, reference);
	} finally {
		picker.close();
		await fixture.dispose();
	}
}

void test("OpenTUI @ picker 随选择更新同屏预览，首次 Enter 插入正确引用", previewSelectionBeforeInserting);
