import assert from "node:assert/strict";
import { test } from "node:test";

import { FileActionFeedback } from "./reviewEditor.js";

/** 不启动宿主程序，只检查操作返回时是否仍属于当前选中的文件 */
async function fileFeedback(): Promise<void> {
	const feedback: FileActionFeedback = new FileActionFeedback();
	const notices: string[] = [];
	const report: (message: string) => void = notices.push.bind(notices);
	const stale: Promise<void> = feedback.show(Promise.resolve("旧文件路径"), report);
	feedback.clear();
	await stale;
	const first: Promise<void> = feedback.show(Promise.reject(new Error("过期的打开失败")), report);
	await feedback.show(Promise.resolve("复制成功"), report);
	await first;
	await feedback.show(Promise.reject(new Error("当前打开失败")), report);
	assert.deepEqual(notices, ["复制成功", "当前打开失败"]);
}

void test("FileActionFeedback 切换目标或发起新请求时丢弃旧文件的成功和失败回执", fileFeedback);
