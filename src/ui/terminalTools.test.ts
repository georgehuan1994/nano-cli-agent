import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";

import { StyledText } from "@opentui/core";
import { createTestRenderer, type TestRendererSetup } from "@opentui/core/testing";

import { createPatchEvidence, type IPatchEvidence } from "../agent/execution/patchEvidence.js";
import type { ITerminalState, IToolMessage, TTerminalMessage } from "./controller.js";
import { type ITerminalTheme, terminalTheme } from "./terminalTheme.js";
import { type IToolLayout, toolDetails, toolTitle } from "./terminalTools.js";
import { TerminalTranscript } from "./terminalTranscript.js";

const theme: ITerminalTheme = terminalTheme({ defaultBackground: "#101010", defaultForeground: "#f0f0f0" });
const layout: IToolLayout = {
	theme, root: process.cwd(), columns: 80, widthMethod: "unicode", selected: false, expanded: false,
};

/**
 * 只读取展示字符，保留真实换行
 * @param styled 工具标题或正文
 */
function content(styled: StyledText | undefined): string {
	let text: string = "";
	for (const chunk of styled?.chunks ?? []) {
		text += chunk.text;
	}

	return text;
}

/**
 * 指定只包含目标记录的独立终端快照
 * @param messages 当前按首次出现时间排序的消息投影
 */
function snapshot(messages: readonly TTerminalMessage[]): ITerminalState {
	return {
		messages, streamingText: undefined, model: "test", workspaceRoot: layout.root, projectInstructions: "",
		scope: "workspace", executionAvailable: true, jobs: [], usage: undefined, contextWindow: undefined,
		approval: undefined, permissionStatus: undefined, exitRequested: false,
	};
}

/**
 * 构造单次补丁中有实际变更证据的文件
 * @param name 工作区内的相对路径
 * @param before 修改前文本
 * @param after 修改后文本
 */
function evidence(name: string, before: string, after: string): IPatchEvidence {
	const file: string = join(layout.root, name);
	return createPatchEvidence(file, file, Buffer.from(before), Buffer.from(after));
}

/**
 * 使用与实时和重开相同的补丁收据生成显示数据
 * @param proofs 一次成功变更的文件
 */
function patchMessage(proofs: readonly IPatchEvidence[]): IToolMessage {
	const applied: string[] = [];
	for (const proof of proofs) {
		applied.push(proof.afterPath ?? proof.beforePath ?? "");
	}

	return {
		id: 3, role: "tool", name: "applyPatch", status: "已完成", input: "不应显示为证据的请求",
		patch: { status: "applied", applied, evidence: proofs, conflicts: [] },
	};
}

/** 使用真实 OpenTUI 验证提交后即可扫读两条变化，调整窗口后重算显示行预算 */
async function previewAndResize(): Promise<void> {
	const fixture: TestRendererSetup = await createTestRenderer({ width: 120, height: 24 });
	const transcript: TerminalTranscript = new TerminalTranscript(fixture.renderer.root.ctx, theme, new StyledText([]));
	fixture.renderer.root.add(transcript.root);
	try {
		const source: string = "const x = '" + "A".repeat(80) + "';";
		const proof: IPatchEvidence = evidence("change.ts", "context\nold\n", `context\n${source}\n`);
		transcript.update(snapshot([patchMessage([proof])]));
		await fixture.flush();
		const wide: string = fixture.captureCharFrame();
		assert.ok(wide.includes("• 修改 change.ts +1 -1 · 已完成"));
		assert.ok(wide.includes("2   │ -old"));
		assert.ok(wide.includes("  2 │ +" + source));
		assert.doesNotMatch(wide, /不应显示|context|Alt\+Enter/u);
		let syntax: boolean = false;
		for (const line of fixture.captureSpans().lines) {
			for (const span of line.spans) {
				syntax ||= span.text === "const" && span.fg.equals(theme.diff.add.keyword) &&
					span.bg.equals(theme.diff.add.background);
			}
		}

		assert.ok(syntax);
		fixture.resize(42, 24);
		await fixture.flush();
		const narrow: string = fixture.captureCharFrame();
		assert.match(narrow, /还有 1 个区段 · Alt\+Enter 展开/u);
		assert.equal(narrow.match(/A{5,}/gu)?.length, 2);
		transcript.toggleSelected();
		await fixture.flush();
		const expanded: string = fixture.captureCharFrame();
		assert.ok(expanded.includes("1 1 │  context"));
		assert.equal(expanded.match(/A/gu)?.length, 80);
		assert.equal(expanded.match(/\+const/gu)?.length, 1);
		assert.doesNotMatch(expanded, /不应显示|Alt\+Enter 展开/u);
	} finally {
		await fixture.dispose();
	}
}

/** 多个文件共享批次预算，跨段提示也占用单文件预算 */
function previewLimits(): void {
	const context: string = "\na\nb\nc\nd\ne\nf\ng\n";
	const first: IPatchEvidence = evidence("A.ts", context + "end\n", "one\n" + context + "end\ntwo\n");
	const next: IPatchEvidence = evidence("B.ts", "", "b1\nb2\nb3\nb4\n");
	const last: IPatchEvidence = evidence("C.ts", "", "c1\nc2\n");
	const patch: IToolMessage = { ...patchMessage([first, next, last]), target: "A.ts, B.ts, C.ts" };
	const collapsed: string = content(toolDetails(patch, layout));
	assert.match(collapsed, /[+]one *\n {2}⋮\n.*[+]two/u);
	assert.match(collapsed, /[+]b3/u);
	assert.doesNotMatch(collapsed, /b4|C\.ts|c1|已截断/u);
	assert.match(collapsed, /还有 1 个文件、1 个区段 · Alt\+Enter 展开/u);
	const expanded: string = content(toolDetails(patch, { ...layout, expanded: true }));
	assert.match(expanded, /输入目标 · A\.ts, B\.ts, C\.ts/u);
	assert.match(expanded, /[+]b4/u);
	assert.match(expanded, /C\.ts/u);
	assert.match(expanded, /[+]c2/u);
	assert.doesNotMatch(expanded, /还有|不应显示/u);

	assert.ok(patch.patch !== undefined);
	const conflict: IToolMessage = {
		...patch, status: "部分完成", patch: {
			...patch.patch, status: "conflict",
			conflicts: [{ path: "冲突.ts", message: "文件被修改" }], uncertain: ["D.ts", "E.ts"],
		},
	};
	assert.match(content(toolTitle(conflict, layout)), /部分完成 · 冲突 冲突\.ts · 2 项待核实 · 文件被修改/u);
	assert.match(content(toolDetails(conflict, { ...layout, expanded: true })), /待核实 · E\.ts · \/diff/u);
	for (const status of ["binary", "truncated"] as const) {
		const message: IToolMessage = patchMessage([{
			...first, status, lines: [], additions: undefined, deletions: undefined,
		}]);
		const title: string = content(toolTitle(message, layout));
		assert.ok(title.includes(status === "binary" ? "二进制" : "差异已截断"));
		assert.doesNotMatch(title, /\+\d+ -\d+/u);
		assert.equal(toolDetails(message, layout), undefined);
	}
}

/** 回放两个工具在下一轮乱序完成，验证焦点与只读分组不随故障漂移 */
async function settleJobs(): Promise<void> {
	const fixture: TestRendererSetup = await createTestRenderer({ width: 100, height: 32 });
	const transcript: TerminalTranscript = new TerminalTranscript(fixture.renderer.root.ctx, theme, new StyledText([]));
	fixture.renderer.root.add(transcript.root);
	try {
		const read: IToolMessage = {
			id: 1, role: "tool", name: "readFile", readOnly: true, target: "A.ts", status: "已完成", input: "A.ts",
		};
		const first: IToolMessage = {
			id: 4, role: "tool", name: "execCommand", status: "已启动", target: "J1", input: "first command",
		};
		const second: IToolMessage = { ...first, id: 5, target: "J2", input: "second command" };
		const earlier: IToolMessage[] = [read, { ...read, id: 2, target: "B.ts", input: "B.ts" },
			patchMessage([evidence("A.ts", "old\n", "new\n")])];
		const next: TTerminalMessage = { id: 6, role: "user", content: "下一轮" };
		transcript.update(snapshot([...earlier, first, second]));
		transcript.selectTool(1);
		await fixture.flush();
		assert.match(fixture.captureCharFrame(), /› • 运行 J2 · 已启动/u);
		transcript.update(snapshot([...earlier, first, second, next]));
		await fixture.flush();
		assert.match(fixture.captureCharFrame(), /运行 J1 · 已启动[\s\S]*› • 运行 J2 · 已启动[\s\S]*下一轮/u);
		const exited: IToolMessage = { ...second, status: "通过", exitCode: 0 };
		transcript.update(snapshot([...earlier, first, exited, next]));
		await fixture.flush();
		assert.match(fixture.captureCharFrame(), /› • 运行 J2 · 退出 0/u);
		transcript.update(snapshot([...earlier, { ...first, status: "失败", exitCode: 9 }, exited, next]));
		await fixture.flush();
		const frame: string = fixture.captureCharFrame();
		assert.match(frame, /2 项只读操作 · A\.ts、B\.ts/u);
		assert.match(frame, /修改 A\.ts \+1 -1/u);
		assert.match(frame, /运行 J1 · 失败 \(退出码 9\)[\s\S]*› • 运行 J2 · 退出 0[\s\S]*下一轮/u);
		assert.equal(frame.match(/运行 J1/gu)?.length, 1);
		transcript.toggleSelected();
		await fixture.flush();
		assert.match(fixture.captureCharFrame(), /second command/u);
		assert.doesNotMatch(fixture.captureCharFrame(), /first command/u);
	} finally {
		await fixture.dispose();
	}
}

/** 区分待核实和工具失败，避免把错误输出或缺失的退出码推断为成功 */
function uncertain(): void {
	const message: IToolMessage = {
		id: 1, role: "tool", name: "execCommand", target: "check", status: "通过", input: "check",
		metadata: "工作区 · 作业 J1 · 14 ms", detail: { label: "输出", content: "通过" },
	};
	assert.equal(content(toolTitle(message, layout)), "• 运行 check · 待核实");
	assert.equal(toolDetails(message, layout), undefined);
	const failure: IToolMessage = {
		...message, status: "无法启动", detail: { label: "错误", content: "命令不存在\u202e\n第二行" },
	};
	assert.equal(content(toolTitle(failure, layout)), "• 运行 check · 无法启动 · 命令不存在");
	assert.match(content(toolTitle({ ...failure, detail: { label: "输出", content: "\n不可执行" } }, layout)),
		/无法启动 · 不可执行/u);
	assert.match(content(toolDetails(failure, { ...layout, expanded: true })), /execCommand · 工作区 · 作业 J1 · 14 ms/u);
	assert.match(content(toolDetails(failure, { ...layout, expanded: true })), /第二行/u);
	for (const status of ["已拒绝", "已取消", "超时", "待核实", "不可用"] as const) {
		assert.ok(content(toolTitle({ ...message, status }, layout)).endsWith(status));
	}
}

void test("OpenTUI 直接展示实际 +1 -1 修改并在缩窗后重算预览预算", previewAndResize);
void test("applyPatch 预览每文件最多 3 行、总计 6 行，区分隐藏、冲突和证据截断", previewLimits);
void test("TerminalTranscript 在 J2 成功后把 J1 失败更新到原行且选中目标不动", settleJobs);
void test("execCommand 失败保留原因，缺失 exitCode 不向用户报告成功", uncertain);
