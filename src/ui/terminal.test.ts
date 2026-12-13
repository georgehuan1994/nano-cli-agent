import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";

import {
	type CapturedSpan, CliRenderEvents, type Renderable, RGBA, TextareaRenderable, TextAttributes,
} from "@opentui/core";
import { createTestRenderer, type TestRendererSetup } from "@opentui/core/testing";

import { createPatchEvidence, type IPatchEvidence } from "../agent/execution/patchEvidence.js";
import type { IExecutionSummary, IExecutionTerminal, TTerminalEvent } from "../agent/execution/types.js";
import type { IFilePreview } from "../agent/sessions/filePreview.js";
import type { IFileReferenceInput, IFileReferencePreview } from "../agent/sessions/fileReferences.js";
import type { IReviewTurn } from "../agent/sessions/review.js";
import type { TInputDecision } from "../agent/sessions/runtime.js";
import type { ISessionSummary } from "../agent/sessions/store.js";
import { type ISessionWorkspace, verifyReadingWorkspace } from "../agent/sessions/workspace.js";
import type { IApprovalView, TApprovalDecision } from "./approvals.js";
import type { IModelInput, ITerminalState, IToolMessage, TTerminalMessage } from "./controller.js";
import { mountTerminal, type TTerminalController } from "./terminal.js";
import { type ITerminalTheme, terminalTheme } from "./terminalTheme.js";

interface IDecision {
	/** 被本次输入处理的审批请求编号 */
	id: string;
	/** 渲染器送出的可见选择 */
	decision: TApprovalDecision;
}

class LocalPty implements IExecutionTerminal {
	public readonly writes: string[] = [];
	public readonly sizes: [number, number][] = [];
	public connections: number = 0;
	private receive: ((event: TTerminalEvent) => void) | undefined;

	/**
	 * 将夹具的历史与后续输出送给嵌入组件
	 * @param receive 视图的原始数据接收函数
	 */
	public connect(receive: (event: TTerminalEvent) => void): void {
		this.connections++;
		this.receive = receive;
		this.output("PTY READY\x1b[6n");
	}

	/**
	 * 模拟 PTY 输出普通字符与原样 ANSI
	 * @param text 子进程提供的文本
	 */
	public output(text: string): void {
		this.receive?.({ type: "output", bytes: Buffer.from(text) });
	}

	/**
	 * 保存组件编码后的输入，确保目标作业和字节匹配
	 * @param data 键盘、粘贴或自动响应数据
	 */
	public write(data: string | Uint8Array): Promise<void> {
		this.writes.push(typeof data === "string" ? data : Buffer.from(data).toString("utf8"));
		return Promise.resolve();
	}

	/**
	 * 保存视图同步的真实布局尺寸
	 * @param columns 当前字符网格列数
	 * @param rows 当前字符网格行数
	 */
	public resize(columns: number, rows: number): Promise<void> {
		this.sizes.push([columns, rows]);
		return Promise.resolve();
	}

	/** 结束此视图的终端订阅 */
	public detach(): void {
		this.receive = undefined;
	}
}

class LocalController implements TTerminalController {
	public readonly inputHistory: readonly string[] = ["既有输入"];
	public readonly submissions: string[] = [];
	public readonly referenceInputs: IFileReferenceInput[] = [];
	public readonly previews: string[] = [];
	public previewRead: TTerminalController["readFilePreview"] | undefined;
	public referenceFailure: string | undefined;
	public referenceGate: Promise<void> | undefined;
	public inputGate: Promise<void> | undefined;
	public inputFailure: string | undefined;
	public readonly inputs: IModelInput[] = [];
	public readonly decisions: IDecision[] = [];
	public readonly selections: [string, number, string | undefined][] = [];
	public readonly reruns: [string, string][] = [];
	public cancellations: number = 0;
	public readonly terminals: Map<string, LocalPty> = new Map<string, LocalPty>();
	private listener: (() => void) | undefined;
	private state: ITerminalState = {
		messages: [{
			id: 1, role: "tool", name: "execCommand", status: "已完成", input: "fixture-input",
			detail: { label: "输出", content: "fixture-result" },
		}], streamingText: undefined, model: "test-model", workspaceRoot: "E:\\专案", scope: "workspace",
		projectInstructions: "E:\\专案\\AGENTS.md",
		executionAvailable: true, jobs: [], usage: undefined, contextWindow: undefined,
		approval: undefined, permissionStatus: undefined, exitRequested: false,
	};

	/** 返回业务对渲染器发布的当前状态 */
	public snapshot(): ITerminalState {
		return this.state;
	}

	/**
	 * 更改夹具状态并通知真实视图
	 * @param state 本次需要修改的业务字段
	 */
	public update(state: Partial<ITerminalState>): void {
		this.state = { ...this.state, ...state };
		this.listener?.();
	}

	/**
	 * 保存 OpenTUI 的状态监听函数
	 * @param listener 要处理状态变化的渲染回调
	 */
	public subscribe(listener: () => void): () => void {
		this.listener = listener;
		return this.unsubscribe.bind(this);
	}

	/**
	 * 记录 OpenTUI 提交的原始编辑内容
	 * @param text 用户编辑的全部文本
	 * @param references 解析后的模型输入和来源
	 */
	public submit(text: string, references?: IFileReferenceInput): Promise<void> {
		this.submissions.push(text);
		if (references !== undefined) {
			this.referenceInputs.push(references);
		}

		return Promise.resolve();
	}

	/**
	 * 控制实际编辑器收到输入确认的时机，结算另由运行时测试覆盖
	 * @param input 用户提交的原始版本和预检引用
	 */
	public async submitInput(input: IModelInput): Promise<TInputDecision> {
		this.inputs.push(input);
		if (this.inputGate !== undefined) {
			await this.inputGate;
		}

		const { inputId, prompt, references }: IModelInput = input;
		if (this.inputFailure !== undefined) {
			return { status: "rejected", inputId, reason: this.inputFailure };
		}

		await this.submit(prompt, references);
		return { status: "started", inputId, turnId: inputId, completion: Promise.resolve() };
	}

	/** 返回可由选择器筛选的路径列表 */
	public fileReferencePaths(): Promise<readonly string[]> {
		return Promise.resolve(["README.md", "中文 路径.ts"]);
	}

	/**
	 * 返回选定路径的文本预览
	 * @param path 选择器传递的文件路径
	 */
	public previewFileReference(path: string): Promise<IFileReferencePreview> {
		return Promise.resolve({ reference: `@${JSON.stringify(path)}:L1-L2`, lines: ["1  文件预览", "2  摘录"],
			truncated: false });
	}

	/**
	 * 对话使用可控的慢请求，工作树直接验证所选文件
	 * @param path 请求的项目路径
	 * @param signal 面板的取消信号
	 * @param origin 审阅入口对应的工作树版本
	 */
	public async readFilePreview(path: string, signal: AbortSignal, origin?: ISessionWorkspace): Promise<IFilePreview> {
		this.previews.push(path);
		if (this.previewRead !== undefined) {
			return this.previewRead(path, signal, origin);
		}

		assert.ok(origin !== undefined);
		await verifyReadingWorkspace(origin, signal);
		return { root: origin.executionRoot, path, text: await readFile(path, "utf8"), truncated: false };
	}

	/**
	 * 模拟发送时重新读取文件，允许注入已经过期的引用
	 * @param prompt 原始用户输入
	 */
	public async prepareFileReferences(prompt: string): Promise<IFileReferenceInput | undefined> {
		if (this.referenceFailure !== undefined) {
			throw new Error(this.referenceFailure);
		}

		await this.referenceGate;
		return { input: `${prompt}\n重新读取的文本`, references: [
			{ path: "中文 路径.ts", startLine: 1, endLine: 2, resolvedThroughLine: 2, truncated: false },
		] };
	}

	/**
	 * 捕获审阅确认后交给控制器的原操作标识
	 * @param turnId 原操作的轮次编号
	 * @param operationId 将重新运行的原命令编号
	 */
	public rerunVerification(turnId: string, operationId: string): Promise<void> {
		this.reruns.push([turnId, operationId]);
		return Promise.resolve();
	}

	/** 记录 Esc 并清除活动审批 */
	public cancelTurn(): void {
		this.cancellations++;
		this.update({ approval: undefined, streamingText: undefined });
	}

	/** 关闭恢复列表并把输入权交回编辑器 */
	public dismissSessionPicker(): void {
		this.update({ sessionPicker: undefined });
	}

	/**
	 * 记录键盘处理后的计划、问答或项目选项
	 * @param id 用户确认的画面编号
	 * @param index 面板中的选项位置
	 * @param answer 自由输入的答复
	 */
	public choose(id: string, index: number, answer?: string): Promise<void> {
		this.selections.push([id, index, answer]);
		this.update({ choice: undefined });
		return Promise.resolve();
	}

	/** 关闭当前本地面板并把焦点还给对话 */
	public dismissChoice(): void {
		this.update({ choice: undefined });
	}

	/** 记录真实退出快捷键 */
	public requestExit(): void {
		this.update({ exitRequested: true });
	}

	/**
	 * 保留视图提供的请求编号并模拟审批结束
	 * @param id 视图当前正在展示的请求编号
	 * @param decision 用户通过按键选中的决定
	 */
	public decideApproval(id: string, decision: TApprovalDecision): boolean {
		this.decisions.push({ id, decision });
		this.update({ approval: undefined });
		return true;
	}

	/**
	 * 把视图连接到指定的内存 PTY
	 * @param id 作业编号
	 * @param listener 终端事件订阅
	 */
	public attachTerminal(id: string, listener: (event: TTerminalEvent) => void): IExecutionTerminal | undefined {
		const terminal: LocalPty | undefined = this.terminals.get(id);
		terminal?.connect(listener);
		return terminal;
	}

	/** 解绑视图的状态监听 */
	private unsubscribe(): void {
		this.listener = undefined;
	}
}

/**
 * 创建带有路径、补丁和理由的独立审批
 * @param id 审批请求编号
 */
function approval(id: string): IApprovalView {
	return {
		id,
		request: { action: { kind: "patch", paths: ["E:\\专案\\外部.txt"], patch: "+更新🙂" }, reason: "fixture-reason" },
		text: "请求权限 host\n目标路径 E:\\专案\\外部.txt\n完整补丁 +更新🙂\n理由 fixture-reason",
	};
}

/** 记录挂载的退出回调不应在测试输入中触发 */
function unexpectedExit(): void {
	assert.fail("unexpected terminal exit");
}

/** 使用同一条已落盘的补丁和同一份答复测量四种窗口 */
function visualSample(): Partial<ITerminalState> {
	const root: string = process.cwd();
	const file: string = join(root, "src/controller.ts");
	const proof: IPatchEvidence = createPatchEvidence(file, file, Buffer.from("return title.includes(q)\n"),
		Buffer.from("return title.toLowerCase().includes(q.toLowerCase())\n"));
	const prompt: string = "实施下一阶段";
	const content: string = "已完成 **M3.6 行内 diff**，详见 [PR #18](https://example.invalid/18)。\n\n" +
		"- **提交** `8a3e6f3`\n- **分支** `feature/diff`\n\n### 本阶段交付\n\n" +
		"| 模块 | 实施内容 |\n| --- | --- |\n| 行内差异 | 查看变更 |\n| 工具执行 | 查看结果 |";
	return {
		workspaceRoot: root, messages: [
			{ id: 1, role: "user", content: prompt },
			{ id: 2, role: "tool", name: "applyPatch", status: "已完成", input: "patch",
				patch: { status: "applied", applied: [file], evidence: [proof], unapplied: [], conflicts: [] } },
			{ id: 3, role: "assistant", content },
		],
		review: { current: { id: "sample", prompt, status: "completed", changes: [
			{ path: "src/controller.ts", state: "applied" },
		], uncertain: [], verifications: [] } },
	};
}

/**
 * 核对实际绘制到终端的颜色和修饰，窄屏只检查仍然可见的内容
 * @param fixture 当前真实渲染树
 * @param theme 渲染器使用的派生色板
 */
function checkSampleStyles(fixture: TestRendererSetup, theme: ITerminalTheme): void {
	const seen: Set<string> = new Set();
	for (const line of fixture.captureSpans().lines) {
		for (const span of line.spans) {
			if (span.text.includes("本阶段交付")) {
				assert.ok(span.fg.equals(theme.heading));
				assert.ok((span.attributes & TextAttributes.BOLD) !== 0);
				seen.add("heading");
			}

			if (span.text.includes("Ask nca")) {
				assert.ok(span.bg.equals(theme.composer));
				seen.add("composer");
			}

			if (span.text.includes("toLowerCase")) {
				assert.ok(span.bg.equals(theme.diff.add.background));
				seen.add("diff");
			}
		}
	}

	assert.ok(seen.has("heading") && seen.has("composer"));
	if (fixture.renderer.width >= 80) {
		assert.ok(seen.has("diff"));
	}
}

/**
 * 在当前色板下复核阅读器的单面板、并排和无色可见反馈
 * @param fixture 已挂载对话与审阅入口的渲染器
 * @param app 可记录浏览期间的真实提交行为
 */
async function checkReaderMatrix(fixture: TestRendererSetup, app: LocalController): Promise<void> {
	/** 固定预览范围和查找结果，避免依赖终端颜色判断状态 */
	function read(): Promise<IFilePreview> {
		return Promise.resolve({ root: process.cwd(), path: "说明.md", text: "# 验收\n\n|文件|\n|---|\n|目标|", truncated: true });
	}

	app.previewRead = read;
	app.update({ messages: [{ id: 4, role: "assistant", content: "[阅读入口](说明.md)" }] });
	await fixture.flush();
	fixture.mockInput.pressKey("F4");
	await fixture.flush();
	fixture.mockInput.pressKey("/");
	await fixture.mockInput.pasteBracketedText("目标");
	fixture.mockInput.pressEnter();
	for (const [width, height] of [[120, 32], [80, 23], [43, 14], [150, 35]] as const) {
		fixture.resize(width, height);
		await fixture.flush();
		const frame: string = fixture.captureCharFrame();
		assert.equal(frame.includes("阅读入口"), width >= 120);
		assert.match(frame, /已截断 · 仅查找已加载/u);
		assert.match(frame, /1\/1 +\/目标/u);
		assert.match(frame, /Esc 返回/u);
	}

	fixture.mockInput.pressEscape();
	await fixture.flush();
	assert.equal(app.previews.length, 1);
}

/** 用同一消息夹具检验可读行数、两项操作入口、中文短表和百列代码 */
async function visualMatrix(): Promise<void> {
	const dark: { defaultBackground: string; defaultForeground: string } = {
		defaultBackground: "#0C0C0C", defaultForeground: "#CCCCCC",
	};
	const themes: ITerminalTheme[] = [
		terminalTheme(dark), terminalTheme({ defaultBackground: "#FAFAFA", defaultForeground: "#202020" }),
		terminalTheme(dark, "ansi256"), terminalTheme(dark, "ansi16"), terminalTheme(undefined, "unknown"), terminalTheme(),
	];
	for (const theme of themes) {
		const fixture: TestRendererSetup = await createTestRenderer({ width: 80, height: 23, kittyKeyboard: true });
		const app: LocalController = new LocalController();
		app.update(visualSample());
		const dispose: () => void = mountTerminal(fixture.renderer, app, unexpectedExit, theme);
		try {
			for (const [width, height, expected] of [[80, 23, 17], [43, 14, 8], [120, 32, 26], [150, 35, 29]] as const) {
				fixture.resize(width, height);
				await fixture.flush();
				const frame: string = fixture.captureCharFrame();
				const view: Renderable | undefined = fixture.renderer.root.findDescendantById("conversation");
				assert.ok(view !== undefined && view.height >= expected, frame);
				assert.match(frame, /未验收 · 写入 1 .*\/diff.*\/review/u);
				assert.match(frame, /Ask nca/u);
				assert.doesNotMatch(frame, /回到底部|新活动/u);
				const table: string | undefined = frame.match(/模块 +实施内容[\s\S]*?工具执行 +查看结果/u)?.[0];
				assert.ok(table !== undefined && table.includes("行内差异") && table.split("\n").length <= 5, frame);
				if (width >= 80) {
					assert.match(frame, /实施下一阶段/u);
					assert.match(frame, /-return title.includes\(q\)/u);
					assert.match(frame, /\+return title.toLowerCase\(\).includes\(q.toLowerCase\(\)\)/u);
				}

				checkSampleStyles(fixture, theme);
				if (width >= 120) {
					assert.ok(view.width > 96);
					const code: string = "x".repeat(93);
					const file: string = join(process.cwd(), "wide.ts");
					const proof: IPatchEvidence = createPatchEvidence(file, file, Buffer.from(""), Buffer.from(code + "\n"));
					app.update({ messages: [{ id: 4, role: "tool", name: "applyPatch", status: "已完成", input: "",
						patch: { status: "applied", applied: [file], evidence: [proof], unapplied: [], conflicts: [] } }] });
					await fixture.flush();
					assert.ok(fixture.captureCharFrame().includes("  1 │ +" + code));
					app.update(visualSample());
				}
			}

			await checkReaderMatrix(fixture, app);
			assert.deepEqual(app.submissions, []);
			assert.deepEqual(app.reruns, []);
		} finally {
			dispose();
			await fixture.dispose();
		}
	}
}

/** 检查正式界面的首页、命令菜单、帮助及审批返回后的草稿 */
async function startAndHelp(): Promise<void> {
	const fixture: TestRendererSetup = await createTestRenderer({ width: 120, height: 32, kittyKeyboard: true });
	const app: LocalController = new LocalController();
	app.update({
		messages: [], gitWorkspace: { branch: "feature/welcome", head: "a00123456789" }, gatewayConfigured: true,
	});
	const theme: ITerminalTheme = terminalTheme({ defaultBackground: "#101010", defaultForeground: "#F0F0F0" });
	const dispose: () => void = mountTerminal(fixture.renderer, app, unexpectedExit, theme);
	try {
		await fixture.flush();
		const home: string = fixture.captureCharFrame();
		const wordmark: Renderable | undefined = fixture.renderer.root.findDescendantById("welcome-wordmark");
		assert.ok(wordmark?.visible === true && wordmark.height >= 5);
		assert.match(home, /Nano CLI Agent/u);
		assert.match(home, /v\d+\.\d+\.\d+/u);
		assert.match(home, /› Ask nca about your project · \/ for commands/u);
		assert.equal(home.match(/test-model/gu)?.length, 1);
		assert.match(home, /E:\\专案/u);
		assert.match(home, /feature\/welcome/u);
		assert.match(home, /workspace/u);
		assert.match(home, /Files · patch · shell/u);
		assert.match(home, /API key configured/u);
		assert.match(home, /Ctrl\+C ×2 退出/u);

		/**
		 * 查找使用暗色终端混合底色的输入区
		 * @param span 当前帧的一段同色文本
		 */
		function hasComposerFill(span: CapturedSpan): boolean {
			return span.text.includes("Ask nca") && span.bg.equals(RGBA.fromHex("#2C2C2C"));
		}

		let composerFound: boolean = false;
		for (const line of fixture.captureSpans().lines) {
			composerFound ||= line.spans.some(hasComposerFill);
		}

		assert.ok(composerFound);
		const directory: string = "E:\\专案\\版本交付\\基础工具\\终端交互\\权限处理\\验证记录\\本次任务验证";
		app.update({ gitWorkspace: { head: "b00123456789" }, executionAvailable: false, workspaceRoot: directory });
		await fixture.flush();
		const detached: string = fixture.captureCharFrame();
		assert.match(detached, /detached b001234/u);
		assert.match(detached, /Tools\s+unavailable/u);
		assert.doesNotMatch(detached, /feature\/welcome/u);
		assert.equal(detached.includes(directory), false);

		fixture.mockInput.pressKey("/");
		await fixture.renderOnce();
		assert.match(fixture.captureCharFrame(), /› \/help/u);
		fixture.mockInput.pressArrow("down");
		await fixture.renderOnce();
		assert.match(fixture.captureCharFrame(), /› \/status/u);
		fixture.mockInput.pressEnter();
		await fixture.renderOnce();
		assert.match(fixture.captureCharFrame(), /Session status/u);
		assert.ok(fixture.captureCharFrame().includes(directory));
		assert.match(fixture.captureCharFrame(), /AGENTS\.md: +E:\\专案\\AGENTS\.md/u);
		fixture.mockInput.pressEscape();
		fixture.mockInput.pressKey("\u001b[47:63;2u");
		await fixture.renderOnce();
		assert.match(fixture.captureCharFrame(), /Keyboard shortcuts/u);
		assert.match(fixture.captureCharFrame(), /Shift\+Enter/u);
		fixture.mockInput.pressEscape();

		fixture.resize(80, 24);
		app.update({ streamingText: "" });
		await fixture.mockInput.pasteBracketedText("请保留中文草稿");
		fixture.mockInput.pressEnter();
		fixture.mockInput.pressEnter();
		await fixture.renderOnce();
		assert.match(fixture.captureCharFrame(), /Draft not sent/u);
		assert.match(fixture.captureCharFrame(), /请保留中文草稿/u);
		assert.deepEqual(app.submissions, ["/status"]);

		fixture.resize(43, 14);
		app.update({ approval: approval("draft") });
		await fixture.renderOnce();
		assert.match(fixture.captureCharFrame(), /Would you like to make the following/u);
		assert.match(fixture.captureCharFrame(), /Press enter to confirm/u);
		fixture.mockInput.pressEscape();
		await fixture.renderOnce();
		assert.match(fixture.captureCharFrame(), /请保留中文草稿/u);
	} finally {
		dispose();
		await fixture.dispose();
	}
}

/** 浅色和窄窗保留可用首页，鼠标入口复用真实命令，已有会话让出欢迎区 */
async function welcomeActions(): Promise<void> {
	const fixture: TestRendererSetup = await createTestRenderer({ width: 43, height: 14, useMouse: true });
	const app: LocalController = new LocalController();
	app.update({ messages: [], sessionId: "first" });
	const theme: ITerminalTheme = terminalTheme({ defaultBackground: "#F5F5F5", defaultForeground: "#202020" });
	const dispose: () => void = mountTerminal(fixture.renderer, app, unexpectedExit, theme);
	try {
		await fixture.flush();
		const compact: string = fixture.captureCharFrame();
		assert.equal(fixture.renderer.root.findDescendantById("welcome-wordmark")?.visible, false);
		assert.match(compact, /Nano CLI Agent/u);
		assert.match(compact, /\/resume/u);
		assert.match(compact, /\/permissions/u);
		assert.match(compact, /test-model/u);
		assert.match(compact, /E:\\专案/u);
		assert.match(compact, /Ask nca · \/ for commands/u);

		fixture.resize(96, 30);
		await fixture.flush();
		const resume: Renderable | undefined = fixture.renderer.root.findDescendantById("welcome-resume");
		assert.ok(resume !== undefined && resume.width > 0 && resume.height > 0);
		await fixture.mockMouse.click(resume.x + 1, resume.y);
		const permission: Renderable | undefined = fixture.renderer.root.findDescendantById("welcome-permissions");
		assert.ok(permission !== undefined && permission.width > 0 && permission.height > 0);
		await fixture.mockMouse.click(permission.x + 1, permission.y);
		assert.deepEqual(app.submissions, ["/resume", "/permissions"]);

		app.update({ messages: [{ id: 1, role: "user", content: "开始实现" }], streamingText: "" });
		await fixture.flush();
		assert.match(fixture.captureCharFrame(), /开始实现/u);
		assert.doesNotMatch(fixture.captureCharFrame(), /\/resume/u);
		app.update({ messages: [], streamingText: undefined, sessionId: "second" });
		await fixture.flush();
		assert.match(fixture.captureCharFrame(), /\/resume/u);
		assert.doesNotMatch(fixture.captureCharFrame(), /开始实现/u);
	} finally {
		dispose();
		await fixture.dispose();
	}
}

/** OpenTUI 用渲染帧和请求编号屏蔽抢先、粘贴和迟到的审批输入 */
async function approvalKeys(): Promise<void> {
	const fixture: TestRendererSetup = await createTestRenderer({ width: 72, height: 20, kittyKeyboard: true });
	const app: LocalController = new LocalController();
	const dispose: () => void = mountTerminal(fixture.renderer, app, unexpectedExit);
	try {
		app.update({ approval: approval("first"), streamingText: "" });
		fixture.mockInput.pressEnter();
		assert.equal(app.decisions.length, 0);
		await fixture.renderOnce();
		const frame: string = fixture.captureCharFrame();
		assert.match(frame, /fixture-reason/u);
		assert.match(frame, /目标路径 E:\\专案\\外部.txt/u);
		assert.match(frame, /\+更新🙂/u);
		assert.match(frame, /› 3\. No, and tell nca/u);
		assert.doesNotMatch(frame, /test-model/u);
		await fixture.mockInput.pasteBracketedText("untrusted paste\n");
		fixture.mockInput.pressEnter();
		assert.deepEqual(app.decisions, [{ id: "first", decision: "deny" }]);

		app.update({ approval: approval("second") });
		fixture.mockInput.pressArrow("right");
		fixture.mockInput.pressEnter();
		assert.equal(app.decisions.length, 1);
		await fixture.renderOnce();
		fixture.mockInput.pressArrow("right");
		fixture.mockInput.pressEnter();
		assert.deepEqual(app.decisions.at(-1), { id: "second", decision: "once" });

		app.update({ approval: approval("third") });
		await fixture.renderOnce();
		fixture.mockInput.pressEscape();
		await fixture.renderOnce();
		assert.equal(app.cancellations, 1);
		assert.equal(app.decisions.length, 2);
		assert.doesNotMatch(fixture.captureCharFrame(), /untrusted paste/u);
		assert.match(fixture.captureCharFrame(), /test-model/u);
	} finally {
		dispose();
		await fixture.dispose();
	}
}

/** OpenTUI 在缩放前后保留 Unicode 草稿、输入历史和工具详情折叠 */
async function composeAndInspect(): Promise<void> {
	const fixture: TestRendererSetup = await createTestRenderer({ width: 72, height: 20, kittyKeyboard: true });
	const app: LocalController = new LocalController();
	const dispose: () => void = mountTerminal(fixture.renderer, app, unexpectedExit);
	try {
		await fixture.renderOnce();
		assert.match(fixture.captureCharFrame(), /运行 · 待核实/u);
		assert.doesNotMatch(fixture.captureCharFrame(), /通过|退出 0/u);
		assert.doesNotMatch(fixture.captureCharFrame(), /fixture-result/u);
		fixture.mockInput.pressEnter({ meta: true });
		await fixture.renderOnce();
		assert.match(fixture.captureCharFrame(), /fixture-result/u);
		assert.match(fixture.captureCharFrame(), /execCommand/u);

		app.update({ streamingText: "" });
		fixture.mockInput.pressKey("/");
		await fixture.renderOnce();
		assert.match(fixture.captureCharFrame(), /› \/help/u);
		fixture.mockInput.pressEscape();
		await fixture.renderOnce();
		assert.doesNotMatch(fixture.captureCharFrame(), /› \/help/u);
		assert.equal(app.cancellations, 0);
		fixture.mockInput.pressEscape();
		await fixture.renderOnce();
		assert.doesNotMatch(fixture.captureCharFrame(), /fixture-result/u);
		assert.equal(app.cancellations, 0);
		fixture.mockInput.pressEscape();
		assert.equal(app.cancellations, 0);
		await fixture.renderOnce();
		assert.match(fixture.captureCharFrame(), /再按 Esc 中断/u);
		fixture.mockInput.pressEscape();
		assert.equal(app.cancellations, 1);
		fixture.mockInput.pressKey("\u007f");

		await fixture.mockInput.pasteBracketedText("中文🙂草稿");
		fixture.mockInput.pressArrow("up");
		await fixture.renderOnce();
		assert.match(fixture.captureCharFrame(), /既有输入/u);
		fixture.mockInput.pressArrow("down");
		fixture.mockInput.pressEnter({ shift: true });
		await fixture.mockInput.pasteBracketedText("第二行\n第三行");
		fixture.resize(43, 14);
		await fixture.renderOnce();
		assert.match(fixture.captureCharFrame(), /第三行/u);
		assert.deepEqual(app.submissions, []);
		fixture.mockInput.pressEnter();
		assert.deepEqual(app.submissions, ["中文🙂草稿\n第二行\n第三行"]);
	} finally {
		dispose();
		await fixture.dispose();
	}
}

/**
 * 创建一个可以被界面显式选择的宿主终端作业
 * @param id 唯一作业名和会话编号
 */
function terminalJob(id: string): IExecutionSummary {
	return {
		sessionId: id, description: id, scope: "host", cwd: "E:\\专案", inputMode: "pty", startedAt: 1,
		status: "running", startCursor: 0, endCursor: 0,
	};
}

/** 两个嵌入式终端各自收取编码输入与响应，审批隔离和撤销清空焦点 */
async function switchTerminalJobs(): Promise<void> {
	const fixture: TestRendererSetup = await createTestRenderer({
		width: 72, height: 20, kittyKeyboard: true, exitOnCtrlC: false,
	});
	const app: LocalController = new LocalController();
	const first: LocalPty = new LocalPty();
	const second: LocalPty = new LocalPty();
	app.terminals.set("first", first);
	app.terminals.set("second", second);
	app.update({ jobs: [terminalJob("first"), terminalJob("second")] });
	const dispose: () => void = mountTerminal(fixture.renderer, app, unexpectedExit);
	try {
		fixture.mockInput.pressKey("F6");
		await fixture.renderOnce();
		assert.match(fixture.captureCharFrame(), /PTY READY/u);
		assert.match(first.writes.join(""), /\[\d+;\d+R/u);
		assert.deepEqual(first.sizes.at(-1), [68, 5]);
		await fixture.mockInput.pasteBracketedText("输入🙂");
		fixture.mockInput.pressKey("F7");
		fixture.mockInput.pressKey("q");
		fixture.resize(58, 18);
		await fixture.renderOnce();
		assert.match(first.writes.join(""), /输入🙂/u);
		assert.equal(second.writes.at(-1), "q");
		assert.deepEqual(second.sizes.at(-1), [54, 5]);
		fixture.mockInput.pressCtrlC();
		assert.equal(second.writes.at(-1), "\u0003");
		assert.equal(app.snapshot().exitRequested, false);
		fixture.mockInput.pressKey("F7");
		await fixture.renderOnce();
		assert.equal(first.connections, 1);
		assert.equal(second.connections, 1);

		const writesBeforeApproval: number = first.writes.length;
		app.update({ approval: approval("third") });
		await fixture.mockInput.pasteBracketedText("禁止转发");
		fixture.mockInput.pressKey("y");
		first.output("\x1b[6n");
		assert.equal(first.writes.length, writesBeforeApproval);
		await fixture.flush();
		app.update({ approval: approval("replacement") });
		fixture.mockInput.pressEnter();
		fixture.mockInput.pressEscape();
		assert.deepEqual(app.decisions, []);
		assert.equal(app.cancellations, 0);
		await fixture.flush();
		fixture.mockInput.pressKey("\u001b[13;1:2u");
		assert.deepEqual(app.decisions, []);
		fixture.mockInput.pressEnter();
		assert.deepEqual(app.decisions, [{ id: "replacement", decision: "deny" }]);
		fixture.mockInput.pressKey("\u001b[13;1:2u");
		fixture.mockInput.pressKey("\u001b[121;1:2u");
		assert.equal(first.writes.length, writesBeforeApproval);
		fixture.mockInput.pressKey("r");
		assert.equal(first.writes.at(-1), "r");
		assert.equal(first.connections, 1);
		app.update({ approval: approval("closed") });
		app.update({ approval: undefined, jobs: [] });
		fixture.mockInput.pressKey("z");
		fixture.mockInput.pressEnter();
		await fixture.renderOnce();
		assert.deepEqual(app.submissions, ["z"]);
		assert.doesNotMatch(fixture.captureCharFrame(), /PTY READY/u);
	} finally {
		dispose();
		await fixture.dispose();
	}
}

/** 末项增高时应直接看到差异，不能把详情锁在视口下方 */
async function expandLatestPatch(): Promise<void> {
	const fixture: TestRendererSetup = await createTestRenderer({ width: 80, height: 23, kittyKeyboard: true });
	const app: LocalController = new LocalController();
	const sample: Partial<ITerminalState> = visualSample();
	const patch: TTerminalMessage | undefined = sample.messages?.[1];
	assert.ok(patch?.role === "tool");
	const history: TTerminalMessage[] = [];
	for (let id: number = 0; id < 30; id++) {
		history.push({ id, role: id % 3 === 0 ? "user" : "assistant", content: `早期记录 ${String(id)}` });
	}

	app.update({ ...sample, messages: [...history, { ...patch, id: 30 }] });
	const dispose: () => void = mountTerminal(fixture.renderer, app, unexpectedExit);
	try {
		await fixture.flush();
		assert.equal(fixture.renderer.root.findDescendantById("conversation-prompt")?.visible, false);
		fixture.mockInput.pressEnter({ meta: true });
		await fixture.flush();
		const frame: string = fixture.captureCharFrame();
		assert.match(frame, /↳ 修改/u);
		assert.match(frame, /@@ -1,1 \+1,1 @@/u);
		assert.match(frame, /\+return title.toLowerCase/u);
		assert.doesNotMatch(frame, /回到底部/u);
	} finally {
		dispose();
		await fixture.dispose();
	}
}

/** 在实际底栏区分命令退出、验收用例、重跑归属和过期后的复验提示 */
async function verifyReviewSummary(): Promise<void> {
	const app: LocalController = new LocalController();
	const current: IReviewTurn = {
		id: "T1", status: "completed", prompt: "核对筛选", changes: [], uncertain: [], verifications: [{
			turnId: "T2", operationId: "R2", status: "passed", label: "node --test", endedAt: "2026-12-12T08:00:00Z",
			inputMode: "none", cwd: "repo", exitCode: 0, previousRun: false, attempt: true, output: "", truncated: false,
			canRerun: true,
		}],
	};
	const fixture: TestRendererSetup = await createTestRenderer({ width: 80, height: 23 });
	const dispose: () => void = mountTerminal(fixture.renderer, app, unexpectedExit);
	try {
		app.update({ review: { current, checks: ["test · 通过"], checkSummaries: [
			{ turnId: "T0", operationId: "R2", state: "passed", tests: { passed: 4, total: 4 } },
		] } });
		await fixture.flush();
		assert.match(fixture.captureCharFrame(), /本轮结束 · 退出 0/u);
		assert.doesNotMatch(fixture.captureCharFrame(), /通过|4\/4/u);
		for (const [state, passed, expected] of [
			["failed", 3, /验收失败 · 用例 3\/4/u], ["passed", 4, /验收通过 · 用例 4\/4/u],
			["unverified", 0, /本轮结束 · 未验证/u], ["stale", 4, /已过期 · \/review 核对后复验/u],
		] as const) {
			app.update({ review: { current, checkSummaries: [{
				turnId: "T2", operationId: "R2", state, tests: { passed, total: passed === 0 ? 0 : 4 },
			}] } });
			await fixture.flush();
			assert.match(fixture.captureCharFrame(), expected);
			if (state === "stale" || state === "unverified") {
				assert.doesNotMatch(fixture.captureCharFrame(), /通过|用例|退出 0/u);
			}
		}

		assert.deepEqual(app.reruns, []);
		assert.deepEqual(app.submissions, []);
	} finally {
		dispose();
		await fixture.dispose();
	}
}

/** 结合审批、审阅和后台作业的真实键鼠路径检查失焦、引用与中间光标 */
async function resumeDraftAfterReview(): Promise<void> {
	for (const [width, height, theme] of [
		[80, 23, terminalTheme({ defaultBackground: "#0C0C0C", defaultForeground: "#CCCCCC" })],
		[43, 14, terminalTheme(undefined, "unknown")],
	] as const) {
		const fixture: TestRendererSetup = await createTestRenderer({ width, height, kittyKeyboard: true });
		const app: LocalController = new LocalController();
		const current: IReviewTurn = {
			id: "turn", status: "completed", prompt: "检查筛选", changes: [], uncertain: [], verifications: [],
		};
		const job: IToolMessage = {
			id: 2, role: "tool", name: "execCommand", target: "J1", input: "node --test", status: "已启动",
		};
		const question: TTerminalMessage = { id: 1, role: "user", content: current.prompt };
		const answer: TTerminalMessage = { id: 3, role: "assistant", content: "等待输出\n".repeat(48) };
		const draft: string = "复核🙂e\u0301\n@\"中文 路径.ts\":L1-L2";
		app.update({ messages: [question, job, answer], review: { current } });
		const dispose: () => void = mountTerminal(fixture.renderer, app, unexpectedExit, theme);
		try {
			const editor: Renderable | undefined = fixture.renderer.root.findDescendantById("composer");
			const review: Renderable | undefined = fixture.renderer.root.findDescendantById("review-link-evidence");
			assert.ok(editor instanceof TextareaRenderable && review !== undefined);
			await fixture.mockInput.pasteBracketedText(draft);
			editor.gotoBufferHome();
			editor.moveCursorRight();
			const cursor: number = editor.cursorOffset;
			fixture.mockInput.pressArrow("up", { meta: true });
			await fixture.flush();
			assert.match(fixture.captureCharFrame(), /运行 J1/u);
			assert.match(fixture.captureCharFrame(), /回到底部/u);
			await fixture.mockMouse.click(review.x + 1, review.y);
			await fixture.flush();
			assert.equal(editor.focused, false);
			app.update({ messages: [question, { ...job, status: "失败", exitCode: 1 }, answer] });
			app.update({ approval: approval("wait") });
			await fixture.flush();
			assert.match(fixture.captureCharFrame(), /外部\.txt/u);
			assert.match(fixture.captureCharFrame(), /› 3\. No/u);
			fixture.mockInput.pressEnter();
			await fixture.flush();
			assert.deepEqual(app.decisions, [{ id: "wait", decision: "deny" }]);
			assert.match(fixture.captureCharFrame(), /审阅/u);
			fixture.mockInput.pressEscape();
			await fixture.flush();
			for (const [cols, rows] of [[120, 32], [80, 23], [43, 14], [120, 32]] as const) {
				fixture.resize(cols, rows);
				await fixture.flush();
				assert.equal(editor.cursorOffset, cursor);
				assert.equal(editor.plainText, draft);
				assert.equal(editor.focused, true);
			}

			assert.match(fixture.captureCharFrame(), /运行 J1 · 失败/u);
			fixture.mockInput.pressEscape();
			await fixture.mockInput.pasteBracketedText("原位");
			assert.equal(editor.plainText, "复原位" + draft.slice(1));
			assert.equal(app.cancellations, 0);
			assert.deepEqual(app.reruns, []);
			assert.deepEqual(app.submissions, []);
		} finally {
			dispose();
			await fixture.dispose();
		}
	}
}

/** 助手的流式 Markdown 和定稿保持同样的段落、列表与代码样式 */
async function renderMarkdown(): Promise<void> {
	const fixture: TestRendererSetup = await createTestRenderer({ width: 80, height: 24, kittyKeyboard: true });
	const app: LocalController = new LocalController();
	const dispose: () => void = mountTerminal(fixture.renderer, app, unexpectedExit);
	const lead: string = "中文 **段落** 与 `inlineCode`\n\n- 第一项\n- 第二项\n";
	const content: string = lead + "\n```\nconst 中文 = 1;\n```";
	try {
		app.update({ messages: [], streamingText: lead });
		await fixture.renderOnce();
		const live: string = fixture.captureCharFrame();
		assert.match(live, /中文 段落 与 inlineCode/u);
		assert.match(live, /第一项/u);
		assert.doesNotMatch(live, /\*\*段落\*\*|`inlineCode`/u);

		app.update({ streamingText: content });
		await fixture.renderOnce();
		assert.match(fixture.captureCharFrame(), /第二项/u);
		assert.match(fixture.captureCharFrame(), /const 中文 = 1;/u);
		app.update({ streamingText: undefined, messages: [{ id: 0, role: "assistant", content }] });
		await fixture.renderOnce();
		const completed: string = fixture.captureCharFrame();
		assert.match(completed, /中文 段落 与 inlineCode/u);
		assert.match(completed, /const 中文 = 1;/u);
		assert.doesNotMatch(completed, /```/u);
	} finally {
		dispose();
		await fixture.dispose();
	}
}

/**
 * 创建能在真实 OpenTUI 中展开的成功只读记录
 * @param id 对话内的唯一行号
 * @param name 工具的实际名称
 */
function readTool(id: number, name: string): IToolMessage {
	return {
		id, role: "tool", name, status: "已完成", readOnly: true, input: `example-${name}`, target: `file-${String(id)}`,
		detail: { label: "输出", content: "只读工具输出\n" + "详细内容\n".repeat(50) },
	};
}

/** 从折叠行展开真实编辑，检查实际行号、颜色、冲突和版本验收均由本地证据提供 */
async function inspectInlinePatch(): Promise<void> {
	const fixture: TestRendererSetup = await createTestRenderer({ width: 80, height: 23, kittyKeyboard: true });
	const app: LocalController = new LocalController();
	const theme: ITerminalTheme = terminalTheme({ defaultBackground: "#101010", defaultForeground: "#F0F0F0" });
	const root: string = process.cwd();
	const file: string = join(root, "中文 文件.ts");
	const proof: IPatchEvidence = createPatchEvidence(file, file, Buffer.from("上下文\nbefore\n"),
		Buffer.from("上下文\nafter\u001B[31m\u202E\n"));
	const patch: IToolMessage = {
		id: 1, role: "tool", name: "applyPatch", status: "部分完成", input: "请求中未生效的内容",
		metadata: "工作区 · 5 ms",
		patch: {
			status: "conflict", applied: [file], evidence: [proof], unapplied: ["other.ts"],
			conflicts: [{ path: "other.ts", phase: "commit", message: "内容发生变化", hunk: 2 }],
		},
	};
	const current: IReviewTurn = {
		id: "changes", prompt: "只改一个文件", changes: [{ path: "中文 文件.ts", state: "applied" }],
		netChanges: ["中文 文件.ts"], limitations: ["补丁间版本不连续"], uncertain: [], verifications: [],
	};
	app.update({ workspaceRoot: root, messages: [patch], review: { current, checks: ["check-1 · 已过期"] } });
	const dispose: () => void = mountTerminal(fixture.renderer, app, unexpectedExit, theme);
	try {
		await fixture.flush();
		const collapsed: string = fixture.captureCharFrame();
		assert.match(collapsed, /补丁 · 部分完成 · 冲突 other\.ts · 内容发生变化/u);
		assert.match(collapsed, /修改 中文 文件\.ts \+1 -1/u);
		assert.match(collapsed, /2 +│ -before[\s\S]*2 │ \+after/u);
		assert.doesNotMatch(collapsed, /@@|上下文|请求中未生效的内容/u);
		fixture.mockInput.pressEnter({ meta: true });
		await fixture.flush();
		const expanded: string = fixture.captureCharFrame();
		assert.match(expanded, /提交冲突 · other\.ts · 第 2 段 · 内容发生变化/u);
		assert.match(expanded, /未写入 · other\.ts/u);
		assert.match(expanded, /@@ -1,2 \+1,2 @@/u);
		assert.ok(expanded.includes("1 1 │  上下文"));
		assert.ok(expanded.includes("2   │ -before"));
		assert.ok(expanded.includes("  2 │ +after"));
		assert.doesNotMatch(expanded, /请求中未生效的内容|\u202E/u);
		assert.equal(expanded.includes("\u001B"), false);
		let added: boolean = false;
		let removed: boolean = false;
		for (const line of fixture.captureSpans().lines) {
			for (const span of line.spans) {
				added ||= span.text.includes("after") && span.bg.equals(theme.diff.add.background);
				removed ||= span.text.includes("before") && span.bg.equals(theme.diff.delete.background);
			}
		}

		assert.ok(added && removed);
		fixture.mockInput.pressEscape();
		await fixture.flush();
		await fixture.mockInput.pasteBracketedText("/review");
		fixture.mockInput.pressEnter();
		await fixture.flush();
		const reviewed: string = fixture.captureCharFrame();
		assert.match(reviewed, /check-1 · 已过期/u);
		assert.match(reviewed, /结构化补丁净变化/u);
		assert.match(reviewed, /范围受限 · 补丁间版本不连续/u);
		assert.match(reviewed, /\/diff 查看当前工作树/u);
		assert.deepEqual(app.submissions, []);
	} finally {
		dispose();
		await fixture.dispose();
	}
}

/** 组内只读详情可单独浏览，补丁、失败和待核实工具保持可见 */
async function inspectToolGroups(): Promise<void> {
	const fixture: TestRendererSetup = await createTestRenderer({ width: 80, height: 24, kittyKeyboard: true });
	const app: LocalController = new LocalController();
	const dispose: () => void = mountTerminal(fixture.renderer, app, unexpectedExit);
	try {
		app.update({
			messages: [readTool(1, "readFile"),
				{ id: 2, role: "tool", name: "searchFiles", status: "执行中", input: "example-searchFiles" }],
			streamingText: "",
		});
		await fixture.renderOnce();
		assert.match(fixture.captureCharFrame(), /读取 file-1 · 已完成/u);
		assert.match(fixture.captureCharFrame(), /搜索 · 执行中/u);
		assert.doesNotMatch(fixture.captureCharFrame(), /项只读操作/u);

		app.update({ messages: [
			readTool(1, "readFile"), readTool(2, "searchFiles"),
			{ id: 3, role: "tool", name: "applyPatch", status: "部分完成", input: "patch" },
			{ id: 4, role: "tool", name: "execCommand", status: "失败", exitCode: 7, input: "test" },
			{ id: 5, role: "tool", name: "runCode", status: "待核实", input: "code" },
		], streamingText: undefined });
		await fixture.renderOnce();
		const collapsed: string = fixture.captureCharFrame();
		assert.match(collapsed, /2 项只读操作 · file-1、file-2/u);
		assert.doesNotMatch(collapsed, /readFile|searchFiles/u);
		assert.match(collapsed, /补丁 · 部分完成/u);
		assert.match(collapsed, /运行 · 失败 \(退出码 7\)/u);
		assert.match(collapsed, /执行代码 · 待核实/u);

		for (let index: number = 0; index < 3; index++) {
			fixture.mockInput.pressArrow("up", { meta: true });
		}

		fixture.mockInput.pressEnter({ meta: true });
		await fixture.renderOnce();
		assert.match(fixture.captureCharFrame(), /读取 file-1 · 已完成/u);
		assert.match(fixture.captureCharFrame(), /搜索 file-2 · 已完成/u);
		assert.doesNotMatch(fixture.captureCharFrame(), /只读工具输出/u);
		fixture.mockInput.pressArrow("down", { meta: true });
		fixture.mockInput.pressEnter({ meta: true });
		await fixture.renderOnce();
		const details: string = fixture.captureCharFrame();
		assert.match(details, /↳ 读取 file-1 · 已完成/u);
		assert.match(details, /readFile/u);
		assert.match(details, /只读工具输出/u);
		fixture.mockInput.pressEscape();
		fixture.mockInput.pressEscape();
		await fixture.renderOnce();
		assert.doesNotMatch(fixture.captureCharFrame(), /读取 file-1|readFile|只读工具输出/u);

		fixture.mockInput.pressArrow("down", { meta: true });
		fixture.mockInput.pressEnter({ meta: true });
		await fixture.renderOnce();
		assert.match(fixture.captureCharFrame(), /↳ 补丁/u);
		fixture.mockInput.pressArrow("down", { meta: true });
		app.update({ streamingText: "" });
		fixture.mockInput.pressEscape();
		await fixture.renderOnce();
		assert.doesNotMatch(fixture.captureCharFrame(), /↳ 补丁/u);
		assert.equal(app.cancellations, 0);
		fixture.mockInput.pressKey("o", { ctrl: true });
		await fixture.flush();
		assert.equal(fixture.renderer.root.findDescendantById("conversation-1")?.visible, true);
		fixture.mockInput.pressKey("o", { ctrl: true });
		await fixture.flush();
		assert.equal(fixture.renderer.root.findDescendantById("conversation-1")?.visible, false);
	} finally {
		dispose();
		await fixture.dispose();
	}
}

/** 阅读早期消息时保留滚动位置，并可用快捷键返回最新消息 */
async function followNewMessages(): Promise<void> {
	const fixture: TestRendererSetup = await createTestRenderer({ width: 80, height: 20, kittyKeyboard: true });
	const app: LocalController = new LocalController();
	const dispose: () => void = mountTerminal(fixture.renderer, app, unexpectedExit);
	const target: string = "pnpm test " + "a".repeat(38);
	const messages: TTerminalMessage[] = [
		{ id: 0, role: "tool", name: "execCommand", status: "已启动", input: target, target },
	];
	for (let id: number = 1; id < 30; id++) {
		messages.push({ id, role: "assistant", content: `较早记录 ${String(id)}` });
	}

	messages.push({ id: 30, role: "user", content: "本轮请求" },
		{ id: 31, role: "tool", name: "execCommand", status: "已启动", input: "verify", target: "verify" });

	try {
		app.update({ messages });
		await fixture.renderOnce();
		assert.match(fixture.captureCharFrame(), /较早记录 29/u);
		fixture.mockInput.pressKey("\x1b[5~");
		await fixture.renderOnce();
		await fixture.renderOnce();
		const earlier: string = fixture.captureCharFrame();
		assert.match(earlier, /回到底部 · Ctrl\+End/u);
		assert.doesNotMatch(earlier, /较早记录 29/u);

		app.update({ streamingText: "最新的模型输出", messages: [
			{ id: 0, role: "tool", name: "execCommand", status: "失败", exitCode: 1073741819, input: target, target },
			...messages.slice(1, -1), {
				id: 31, role: "tool", name: "execCommand", status: "失败", input: "verify", exitCode: 7, target: "verify",
			}] });
		await fixture.renderOnce();
		const withNewOutput: string = fixture.captureCharFrame();
		assert.equal(withNewOutput.split("\n").slice(0, 6).join("\n"), earlier.split("\n").slice(0, 6).join("\n"));
		assert.doesNotMatch(withNewOutput, /最新的模型输出/u);
		fixture.mockInput.pressKey("o", { ctrl: true });
		await fixture.flush();
		assert.equal(fixture.captureCharFrame().split("\n").slice(0, 6).join("\n"),
			earlier.split("\n").slice(0, 6).join("\n"));
		fixture.mockInput.pressKey("END", { ctrl: true });
		await fixture.renderOnce();
		await fixture.renderOnce();
		const latest: string = fixture.captureCharFrame();
		assert.match(latest, /最新的模型输出/u);
		assert.match(latest, /运行 verify · 失败 \(退出码 7\)/u);
		assert.doesNotMatch(latest, /回到底部/u);
	} finally {
		dispose();
		await fixture.dispose();
	}
}

/** 恢复列表可按方向键选择完整 ID，空列表可以按 Esc 返回 */
async function pickSession(): Promise<void> {
	const fixture: TestRendererSetup = await createTestRenderer({ width: 43, height: 14, kittyKeyboard: true });
	const app: LocalController = new LocalController();
	const latest: ISessionSummary = {
		id: "40000000-0000-4000-8000-000000000002",
		title: "最新需求", branch: "main", updatedAt: "2026-11-03T09:30:00.000Z", incomplete: true,
	};
	const earlier: ISessionSummary = {
		id: "40000000-0000-4000-8000-000000000001",
		title: "上一次需求", branch: "preview", updatedAt: "2026-11-02T09:30:00.000Z", incomplete: false,
	};
	app.update({ sessionPicker: [latest, earlier] });
	const dispose: () => void = mountTerminal(fixture.renderer, app, unexpectedExit);
	try {
		await fixture.renderOnce();
		const opened: string = fixture.captureCharFrame();
		assert.match(opened, /恢复当前目录的会话/u);
		assert.match(opened, /› \[未完成\] 最新需求/u);
		assert.match(opened, /· main/u);
		assert.match(opened, /· preview/u);
		assert.match(opened, /40000000-0000-4000-8000-000000000002/u);
		assert.doesNotMatch(opened, /Ask nca/u);
		assert.match(opened, /Enter 恢复/u);
		await fixture.mockInput.pasteBracketedText("不应粘贴到输入区");
		fixture.mockInput.pressArrow("down");
		await fixture.renderOnce();
		assert.match(fixture.captureCharFrame(), /› 上一次需求/u);
		fixture.mockInput.pressEnter();
		assert.deepEqual(app.submissions, [`/resume ${earlier.id}`]);
		app.update({ sessionNotice: "此会话现已不可用" });
		await fixture.renderOnce();
		assert.match(fixture.captureCharFrame(), /此会话现已不可用/u);

		app.update({ sessionPicker: [], sessionNotice: undefined });
		await fixture.renderOnce();
		assert.match(fixture.captureCharFrame(), /暂无可恢复的会话/u);
		fixture.mockInput.pressEnter();
		assert.equal(app.submissions.length, 1);
		fixture.mockInput.pressEscape();
		await fixture.renderOnce();
		assert.match(fixture.captureCharFrame(), /Ask nca/u);
		assert.doesNotMatch(fixture.captureCharFrame(), /不应粘贴/u);
	} finally {
		dispose();
		await fixture.dispose();
	}
}

/** 会话切换后替换相同编号的旧记录，显示只读提醒并支持本地命令 */
async function switchSession(): Promise<void> {
	const fixture: TestRendererSetup = await createTestRenderer({ width: 80, height: 24, kittyKeyboard: true });
	const app: LocalController = new LocalController();
	const dispose: () => void = mountTerminal(fixture.renderer, app, unexpectedExit);
	try {
		await fixture.mockInput.pasteBracketedText("/resume");
		fixture.mockInput.pressEnter();
		assert.deepEqual(app.submissions, ["/resume"]);
		app.update({ sessionSwitching: true });
		await fixture.renderOnce();
		assert.match(fixture.captureCharFrame(), /正在切换会话/u);
		await fixture.mockInput.pasteBracketedText("切换期间输入");
		fixture.mockInput.pressEnter();
		assert.equal(app.submissions.length, 1);

		app.update({
			sessionId: "current-session", sessionReadOnly: true, sessionSwitching: false,
			sessionNotice: "该会话正由另一进程使用",
			messages: [{ id: 1, role: "user", content: "此前任务的请求" }],
		});
		await fixture.renderOnce();
		const restored: string = fixture.captureCharFrame();
		assert.match(restored, /此前任务的请求/u);
		assert.match(restored, /会话只读/u);
		assert.match(restored, /该会话正由另一进程使用/u);
		assert.doesNotMatch(restored, /execCommand|切换期间输入/u);
		await fixture.mockInput.pasteBracketedText("待发送草稿");
		fixture.mockInput.pressEnter();
		assert.equal(app.submissions.length, 1);
		await fixture.renderOnce();
		assert.match(fixture.captureCharFrame(), /待发送草稿/u);

		for (let index: number = 0; index < "待发送草稿".length; index++) {
			fixture.mockInput.pressBackspace();
		}

		await fixture.mockInput.pasteBracketedText("/new");
		fixture.mockInput.pressEnter();
		assert.deepEqual(app.submissions, ["/resume", "/new"]);
	} finally {
		dispose();
		await fixture.dispose();
	}
}

/** 命令建议只处理普通导航，Esc 返回原草稿和光标 */
async function composeWithMenu(): Promise<void> {
	const fixture: TestRendererSetup = await createTestRenderer({ width: 80, height: 24, kittyKeyboard: true });
	const app: LocalController = new LocalController();
	const dispose: () => void = mountTerminal(fixture.renderer, app, unexpectedExit);
	try {
		const editor: Renderable | undefined = fixture.renderer.root.findDescendantById("composer");
		assert.ok(editor instanceof TextareaRenderable);
		fixture.mockInput.pressKey("/");
		fixture.mockInput.pressArrow("down", { meta: true });
		fixture.mockInput.pressEnter({ meta: true });
		await fixture.flush();
		assert.match(fixture.captureCharFrame(), /› \/help/u);
		assert.match(fixture.captureCharFrame(), /fixture-result/u);
		fixture.mockInput.pressArrow("down");
		fixture.mockInput.pressTab();
		assert.equal(editor.plainText, "/status ");
		assert.equal(editor.cursorOffset, 8);
		assert.deepEqual(app.submissions, []);

		editor.setText("/");
		editor.gotoBufferEnd();
		fixture.mockInput.pressEnter({ shift: true });
		assert.equal(editor.plainText, "/\n");
		assert.deepEqual(app.submissions, []);

		editor.setText("/res");
		editor.cursorOffset = 2;
		fixture.mockInput.pressEscape();
		await fixture.flush();
		assert.doesNotMatch(fixture.captureCharFrame(), /› \/resume +/u);
		assert.equal(editor.plainText, "/res");
		assert.equal(editor.cursorOffset, 2);

		app.update({ sessionPicker: [] });
		fixture.mockInput.pressCtrlC();
		assert.equal(editor.focused, true);
		assert.equal(editor.plainText, "/res");
		assert.equal(editor.cursorOffset, 2);
		fixture.mockInput.pressCtrlC();
		assert.equal(editor.plainText, "");
		assert.equal(app.snapshot().exitRequested, false);
	} finally {
		dispose();
		await fixture.dispose();
	}
}

/** 忙碌与空闲的确认互相隔离，按键重复、焦点变化和超时不会确认 */
async function interruptAndExit(): Promise<void> {
	const fixture: TestRendererSetup = await createTestRenderer({ width: 80, height: 24, kittyKeyboard: true });
	const app: LocalController = new LocalController();
	let exits: number = 0;

	/** 记录确认后的退出请求 */
	function recordExit(): void {
		exits++;
	}

	const dispose: () => void = mountTerminal(fixture.renderer, app, recordExit);
	try {
		app.update({ streamingText: "" });
		fixture.mockInput.pressEscape();
		app.update({ streamingText: undefined });
		app.update({ streamingText: "" });
		fixture.mockInput.pressEscape();
		assert.equal(app.cancellations, 0);

		await fixture.mockInput.pasteBracketedText("保留草稿");
		fixture.mockInput.pressArrow("left");
		fixture.mockInput.pressCtrlC();
		assert.equal(app.cancellations, 1);
		await fixture.mockInput.pasteBracketedText("原位");
		fixture.mockInput.pressEnter();
		assert.deepEqual(app.submissions, ["保留草原位稿"]);

		fixture.mockInput.pressCtrlC();
		fixture.mockInput.pressKey("\u001b[99;5:2u");
		assert.equal(app.snapshot().exitRequested, false);
		fixture.renderer.emit(CliRenderEvents.BLUR);
		fixture.mockInput.pressCtrlC();
		assert.equal(app.snapshot().exitRequested, false);
		await setTimeout(2050);
		fixture.mockInput.pressCtrlC();
		assert.equal(app.snapshot().exitRequested, false);
		app.update({ sessionId: "new-session" });
		fixture.mockInput.pressCtrlC();
		assert.equal(app.snapshot().exitRequested, false);
		fixture.mockInput.pressCtrlC();
		assert.equal(exits, 1);
	} finally {
		dispose();
		await fixture.dispose();
	}
}

/** 验证正常入口在各窗口和主题下保留内容、输入焦点及审批末行 */
async function checkRailSizes(): Promise<void> {
	const themes: readonly ITerminalTheme[] = [
		terminalTheme({ defaultBackground: "#101010", defaultForeground: "#F0F0F0" }),
		terminalTheme({ defaultBackground: "#F5F5F5", defaultForeground: "#202020" }),
		terminalTheme(undefined, "unknown"),
	];
	const directory: string = `E:\\项目\\${"中文目录".repeat(11)}\\交付`;
	for (const theme of themes) {
		const fixture: TestRendererSetup = await createTestRenderer({ width: 120, height: 32 });
		const app: LocalController = new LocalController();
		const dispose: () => void = mountTerminal(fixture.renderer, app, unexpectedExit, theme);
		try {
			for (const [width, height] of [[120, 32], [80, 24], [43, 14]] as const) {
				fixture.resize(width, height);
				app.update({ workspaceRoot: directory, messages: [], gitWorkspace: { head: "b00123456789" },
					approval: undefined });
				await fixture.flush();
				const rail: Renderable | undefined = fixture.renderer.root.findDescendantById("nano");
				const editor: Renderable | undefined = fixture.renderer.root.findDescendantById("composer");
				const welcome: Renderable | undefined = fixture.renderer.root.findDescendantById("welcome");
				assert.ok(rail !== undefined && editor instanceof TextareaRenderable && welcome !== undefined);
				assert.equal(rail.width, Math.min(width - 4, 144));
				assert.equal(welcome.x, rail.x);
				assert.equal(editor.x, rail.x + 2);
				assert.ok(welcome.y <= 1 && editor.y < height && editor.focused);
				const home: string = fixture.captureCharFrame();
				assert.match(home, /Nano CLI Agent/u);
				assert.match(home, /…[^\n]*交付/u);
				assert.match(home, /detached b001234/u);
				app.update({ approval: { ...approval("layout"), text: directory + "\n" + "审批内容\n".repeat(25) } });
				await fixture.flush();
				const frame: string = fixture.captureCharFrame();
				assert.match(frame, /2\. Yes, and approve for this/u);
				assert.match(frame, /› 3\. No, and tell nca/u);
				assert.match(frame, /Press enter to confirm/u);
				assert.doesNotMatch(frame, /Ask nca/u);
			}

			app.update({ approval: undefined, gitWorkspace: undefined, workspaceRoot: "E:\\普通目录" });
			await fixture.flush();
			assert.match(fixture.captureCharFrame(), /普通目录/u);
			assert.doesNotMatch(fixture.captureCharFrame(), /detached/u);
		} finally {
			dispose();
			await fixture.dispose();
		}
	}
}

/** 打开审阅后异步复核版本，验收状态过期时仍能查到成功退出的原命令和重跑历史 */
async function refreshReviewEvidence(): Promise<void> {
	const fixture: TestRendererSetup = await createTestRenderer({ width: 80, height: 23, kittyKeyboard: true });
	class CheckController extends LocalController {
		/** 用户打开面板才触发一次本地版本重读 */
		public reads: number = 0;

		/** 异步通知面板当前文件已被后续修改 */
		public async refreshChecks(): Promise<void> {
			this.reads++;
			await Promise.resolve();
			this.update({ review: { ...this.snapshot().review, checks: ["test · 已过期 · #rerun-id"] } });
		}
	}

	const app: CheckController = new CheckController();
	const current: IReviewTurn = {
		id: "turn", prompt: "重跑验证", changes: [], uncertain: [], status: "completed",
		verifications: [{
			operationId: "first-id", turnId: "turn", label: "pnpm test", cwd: "repo", inputMode: "none",
			status: "passed", previousRun: true, exitCode: 0, output: "原始日志", truncated: false, canRerun: true,
		}, {
			operationId: "rerun-id", turnId: "manual", label: "pnpm test", cwd: "repo", inputMode: "none",
			status: "passed", previousRun: true, attempt: true, exitCode: 0, output: "独立重跑日志",
			truncated: false, canRerun: false,
		}],
	};
	app.update({ review: { current, checks: ["test · 通过 · #rerun-id"] } });
	const dispose: () => void = mountTerminal(fixture.renderer, app, unexpectedExit);
	try {
		await fixture.flush();
		assert.equal(app.reads, 0);
		await fixture.mockInput.pasteBracketedText("/review");
		fixture.mockInput.pressEnter();
		await fixture.flush();
		assert.equal(app.reads, 1);
		assert.match(fixture.captureCharFrame(), /test · 已过期 · #rerun-id/u);
		assert.doesNotMatch(fixture.captureCharFrame(), /test · 通过 · #rerun-id/u);
		fixture.mockInput.pressArrow("right");
		await fixture.flush();
		assert.match(fixture.captureCharFrame(), /操作 #first-id/u);
		assert.match(fixture.captureCharFrame(), /原始日志/u);
		fixture.mockInput.pressArrow("right");
		await fixture.flush();
		const rerun: string = fixture.captureCharFrame();
		assert.match(rerun, /命令 · 上次运行 · 重跑 · 退出 0/u);
		assert.doesNotMatch(rerun, /重跑 · 通过/u);
		assert.match(rerun, /操作 #rerun-id/u);
		assert.match(rerun, /独立重跑日志/u);
		assert.doesNotMatch(rerun, /R 重跑验证/u);
		assert.deepEqual(app.reruns, []);
		assert.deepEqual(app.submissions, []);
	} finally {
		dispose();
		await fixture.dispose();
	}
}

/** 使用实际按键切换审阅范围并确认重跑，审批到达时暂时接管输入 */
async function reviewAndRerun(): Promise<void> {
	const fixture: TestRendererSetup = await createTestRenderer({ width: 90, height: 28, kittyKeyboard: true });
	const app: LocalController = new LocalController();
	const current: IReviewTurn = {
		id: "current", prompt: "复核当前修改", changes: [], uncertain: [], status: "failed",
		budgetReason: "request_limit", verifications: [{
			operationId: "check", turnId: "current", label: "pnpm check", cwd: "E:\\专案", inputMode: "none",
			scope: "workspace",
			status: "failed", previousRun: true, exitCode: 1, output: "fixture-check-output", truncated: true,
			canRerun: true,
		}, {
			operationId: "passed", turnId: "current", label: "pnpm lint", cwd: "E:\\专案", inputMode: "none",
			status: "passed", previousRun: true, exitCode: 0, output: "", truncated: false, canRerun: true,
		}],
	};
	app.update({ messages: [{ id: 0, role: "user", content: current.prompt }], review: {
		current, restored: current, previous: { ...current, id: "previous", prompt: "复核上一轮", verifications: [] },
	} });
	const dispose: () => void = mountTerminal(fixture.renderer, app, unexpectedExit);
	try {
		await fixture.flush();
		assert.match(fixture.captureCharFrame(), /已恢复 · 已达到 30 次模型请求上限/u);
		assert.match(fixture.captureCharFrame(), /复核当前修改/u);
		assert.match(fixture.captureCharFrame(), /\/diff 改动.*\/review 验证/u);
		await fixture.mockInput.pasteBracketedText("/review");
		fixture.mockInput.pressEnter();
		await fixture.flush();
		assert.match(fixture.captureCharFrame(), /上次运行 · 失败 · 退出码 1/u);
		assert.deepEqual(app.submissions, []);
		assert.match(fixture.captureCharFrame(), /fixture-check-output/u);
		assert.match(fixture.captureCharFrame(), /输出记录已截断/u);
		assert.match(fixture.captureCharFrame(), /pnpm lint/u);
		fixture.mockInput.pressKey("f");
		await fixture.flush();
		assert.match(fixture.captureCharFrame(), /未通过/u);
		assert.doesNotMatch(fixture.captureCharFrame(), /pnpm lint/u);
		fixture.mockInput.pressKey("t");
		await fixture.flush();
		assert.match(fixture.captureCharFrame(), /复核上一轮/u);
		fixture.mockInput.pressKey("t");
		await fixture.flush();
		assert.match(fixture.captureCharFrame(), /fixture-check-output/u);
		assert.match(fixture.captureCharFrame(), /输出记录已截断/u);
		fixture.mockInput.pressKey("r");
		fixture.mockInput.pressEnter();
		assert.deepEqual(app.reruns, []);
		await fixture.flush();
		assert.match(fixture.captureCharFrame(), /确认重新运行验证/u);
		assert.match(fixture.captureCharFrame(), /pnpm check/u);
		assert.match(fixture.captureCharFrame(), /目录 E:\\专案 · 输入 none · 权限 workspace/u);
		fixture.mockInput.pressEnter();
		assert.deepEqual(app.reruns, [["current", "check"]]);

		app.update({ approval: approval("review-priority") });
		await fixture.flush();
		assert.doesNotMatch(fixture.captureCharFrame(), /审阅 +改动 +\[验证\]/u);
		fixture.mockInput.pressEscape();
		await fixture.flush();
		assert.match(fixture.captureCharFrame(), /审阅 +改动 +\[验证\]/u);
		assert.match(fixture.captureCharFrame(), /fixture-check-output/u);
		fixture.mockInput.pressEscape();
		await fixture.flush();
		assert.doesNotMatch(fixture.captureCharFrame(), /审阅 +改动 +\[验证\]/u);

		const editor: Renderable | undefined = fixture.renderer.root.findDescendantById("composer");
		const link: Renderable | undefined = fixture.renderer.root.findDescendantById("review-link-evidence");
		assert.ok(editor instanceof TextareaRenderable && link !== undefined);
		await fixture.mockInput.pasteBracketedText("请保留光标🙂");
		editor.gotoBufferHome();
		editor.moveCursorRight();
		const cursor: number = editor.cursorOffset;
		await fixture.mockMouse.drag(link.x + 1, link.y, link.x - 4, link.y);
		await fixture.flush();
		assert.doesNotMatch(fixture.captureCharFrame(), /审阅 +改动 +\[验证\]/u);
		assert.equal(editor.cursorOffset, cursor);
		await fixture.mockMouse.click(link.x + 1, link.y);
		await fixture.flush();
		assert.match(fixture.captureCharFrame(), /审阅 +改动 +\[验证\]/u);
		fixture.mockInput.pressEscape();
		await fixture.flush();
		assert.equal(editor.plainText, "请保留光标🙂");
		assert.equal(editor.cursorOffset, cursor);
	} finally {
		dispose();
		await fixture.dispose();
	}
}

/**
 * 等待异步 Git 差异绘制到 OpenTUI
 * @param fixture 捕获真实终端网格的测试夹具
 * @param expected 当前可见的内容标记
 */
async function waitForReviewFrame(fixture: TestRendererSetup, expected: RegExp): Promise<void> {
	const deadline: number = Date.now() + 5_000;
	for (;;) {
		await fixture.flush();
		const frame: string = fixture.captureCharFrame();
		if (expected.test(frame)) {
			return;
		}

		if (Date.now() >= deadline) {
			assert.match(frame, expected);
		}

		await setTimeout(15);
	}
}

/**
 * 在临时 Git 目录写入可区分暂存和未暂存的测试状态
 * @param root 测试的独占目录
 */
async function prepareReviewFixture(root: string): Promise<void> {
	/**
	 * 建立临时目录的 Git 索引
	 * @param args 要运行的子命令和参数
	 */
	function git(...args: readonly string[]): void {
		execFileSync("git", args, { cwd: root, stdio: "ignore" });
	}

	git("init", "-q");
	const path: string = join(root, "first 文件.txt");
	await writeFile(path, "original-anchor\n", "utf8");
	git("add", "--", ".");
	git("-c", "user.name=Review Fixture", "-c", "user.email=review@example.test",
		"commit", "-qm", "baseline", "--no-gpg-sign");
	await writeFile(path, "staged-anchor\n", "utf8");
	git("add", "--", ".");
	await writeFile(path, "working-anchor\n", "utf8");
	await writeFile(join(root, "second.txt"), "untracked-anchor\n", "utf8");
}

/** 从助手链接打开 Markdown，在查找期间切换布局、接收工具结果和审批，再返回原稿 */
async function readLinkedFile(): Promise<void> {
	const fixture: TestRendererSetup = await createTestRenderer({ width: 120, height: 32, kittyKeyboard: true });
	const app: LocalController = new LocalController();
	const job: IToolMessage = {
		id: 2, role: "tool", name: "execCommand", target: "J1", input: "node --test", status: "已启动",
	};
	const question: TTerminalMessage = { id: 1, role: "user", content: "请核对清单" };
	const answer: TTerminalMessage = {
		id: 3, role: "assistant", content: "[操作说明](docs/使用%20说明.md#表格)\n\n" + "后续行\n".repeat(60),
	};
	const draft: string = "中间🙂光标";
	const terminal: LocalPty = new LocalPty();
	app.terminals.set("first", terminal);
	app.update({ messages: [question, job, answer], jobs: [terminalJob("first")] });
	/**
	 * 提供能在正文远端定位的 Markdown 表格
	 * @param path 助手消息携带的路径
	 */
	function read(path: string): Promise<IFilePreview> {
		return Promise.resolve({
			path, root: app.snapshot().workspaceRoot, truncated: false,
			text: "# 文件标题\n\n" + "前言\n\n".repeat(45) +
				"|动作|结果|\n|---|---|\n|确认|定位成功|\n\n" + "后文\n".repeat(30),
		});
	}

	app.previewRead = read;
	const dispose: () => void = mountTerminal(fixture.renderer, app, unexpectedExit);
	try {
		const editor: Renderable | undefined = fixture.renderer.root.findDescendantById("composer");
		const row: Renderable | undefined = fixture.renderer.root.findDescendantById("conversation-3");
		assert.ok(editor instanceof TextareaRenderable && row !== undefined);
		await fixture.mockInput.pasteBracketedText(draft);
		editor.gotoBufferHome();
		editor.moveCursorRight();
		const cursor: number = editor.cursorOffset;
		fixture.mockInput.pressArrow("up", { meta: true });
		await fixture.flush();
		assert.match(fixture.captureCharFrame(), /操作说明/u);
		await fixture.mockMouse.click(row.screenX + 3, row.screenY);
		await fixture.flush();
		assert.match(fixture.captureCharFrame(), /文件标题/u);
		assert.deepEqual(app.previews, ["docs/使用 说明.md"]);
		assert.equal(editor.focused, false);
		fixture.mockInput.pressKey("/");
		await fixture.mockInput.pasteBracketedText("定位成功");
		await fixture.flush();
		for (const [cols, rows] of [[120, 32], [80, 23], [43, 14], [120, 32], [150, 35]] as const) {
			fixture.resize(cols, rows);
			await fixture.flush();
			const frame: string = fixture.captureCharFrame();
			assert.match(frame, /只读 · docs\/使用 说明\.md/u);
			assert.match(frame, /1\/1 +\/定位成功/u);
			assert.match(frame, /确认\|定位成功/u);
			assert.equal(frame.includes(draft), cols >= 120);
			assert.equal(editor.focused, false);
			assert.equal(editor.cursorOffset, cursor);
			assert.equal(editor.plainText, draft);
		}

		app.update({ messages: [question, { ...job, status: "失败", exitCode: 1 }, answer] });
		app.update({ approval: approval("reading") });
		// 查找的确认键早于审批首次绘制，不得被当成用户的审批选择
		fixture.mockInput.pressEnter();
		await fixture.flush();
		assert.deepEqual(app.decisions, []);
		assert.match(fixture.captureCharFrame(), /› 3\. No/u);
		assert.doesNotMatch(fixture.captureCharFrame(), /定位成功/u);
		fixture.mockInput.pressEnter();
		await fixture.flush();
		assert.deepEqual(app.decisions, [{ id: "reading", decision: "deny" }]);
		assert.match(fixture.captureCharFrame(), /确认\|定位成功/u);
		fixture.mockInput.pressEnter();
		fixture.mockInput.pressKey("F6");
		assert.equal(terminal.connections, 0);
		fixture.mockInput.pressEscape();
		await fixture.flush();
		assert.match(fixture.captureCharFrame(), /运行 J1 · 失败/u);
		assert.match(fixture.captureCharFrame(), /操作说明/u);
		assert.equal(editor.focused, true);
		assert.equal(editor.cursorOffset, cursor);
		assert.equal(editor.plainText, draft);
		assert.equal(app.previews.length, 1);
		assert.deepEqual(app.inputs, []);
		assert.deepEqual(app.submissions, []);
		assert.deepEqual(app.referenceInputs, []);
		fixture.mockInput.pressKey("F6");
		assert.equal(terminal.connections, 1);
	} finally {
		dispose();
		await fixture.dispose();
	}
}

/** 即使后端忽略 abort，同一路径刷新、切换文件及会话失效也不接收旧结果 */
async function ignoreLatePreview(): Promise<void> {
	const fixture: TestRendererSetup = await createTestRenderer({ width: 80, height: 23, kittyKeyboard: true });
	const app: LocalController = new LocalController();
	const signals: AbortSignal[] = [];
	const responses: ((value: IFilePreview) => void)[] = [];
	/**
	 * 保存手动结算读取的回调
	 * @param finish 测试决定何时释放的读取
	 */
	function hold(finish: (value: IFilePreview) => void): void {
		responses.push(finish);
	}

	/**
	 * 模拟底层无法及时取消的读取
	 * @param path 用户从对话选择的目标
	 * @param signal 当前请求的独立取消信号
	 */
	function read(path: string, signal: AbortSignal): Promise<IFilePreview> {
		assert.match(path, /^[ab]\.txt$/u);
		signals.push(signal);
		return new Promise(hold);
	}

	app.previewRead = read;
	app.update({ sessionId: "first", gitWorkspace: { branch: "one", head: "abcdef" },
		messages: [{ role: "assistant", id: 1, content: "[甲](a.txt) [乙](b.txt)" }] });
	const dispose: () => void = mountTerminal(fixture.renderer, app, unexpectedExit);
	const old: IFilePreview = { path: "a.txt", root: app.snapshot().workspaceRoot, text: "过期正文", truncated: false };
	try {
		await fixture.flush();
		fixture.mockInput.pressKey("F4");
		fixture.mockInput.pressKey("F4");
		fixture.mockInput.pressKey("g");
		assert.deepEqual(app.previews, ["a.txt", "b.txt", "b.txt"]);
		assert.equal(signals[0]?.aborted, true);
		assert.equal(signals[1]?.aborted, true);
		responses[2]?.({ ...old, path: "b.txt", text: "最新快照" });
		await fixture.flush();
		responses[0]?.(old);
		responses[1]?.({ ...old, path: "b.txt" });
		await fixture.flush();
		assert.match(fixture.captureCharFrame(), /最新快照/u);
		assert.doesNotMatch(fixture.captureCharFrame(), /过期正文/u);
		fixture.mockInput.pressEscape();
		for (const change of [undefined, { sessionId: "next" }, { workspaceRoot: "E:\\新项目" },
			{ gitWorkspace: { branch: "two", head: "abcdef" } }]) {
			await fixture.flush();
			fixture.mockInput.pressKey("F4");
			await fixture.flush();
			assert.match(fixture.captureCharFrame(), /正在读取/u);
			if (change === undefined) {
				fixture.mockInput.pressEscape();
			} else {
				app.update(change);
			}

			assert.equal(signals.at(-1)?.aborted, true);
			responses.at(-1)?.(old);
			await fixture.flush();
			assert.doesNotMatch(fixture.captureCharFrame(), /过期正文|只读 ·|正在读取/u);
		}

		assert.deepEqual(app.submissions, []);
	} finally {
		dispose();
		await fixture.dispose();
	}
}

/** 在前一个 Git 查询尚未结算时改变目标，返回改动页只接受当前工作树的结果 */
async function switchDuringDiff(): Promise<void> {
	const root: string = await mkdtemp(join(tmpdir(), "nca-late-diff-"));
	const fixture: TestRendererSetup = await createTestRenderer({ width: 120, height: 32, kittyKeyboard: true });
	const app: LocalController = new LocalController();
	app.update({ workspaceRoot: root, gitWorkspace: { branch: "one" } });
	const dispose: () => void = mountTerminal(fixture.renderer, app, unexpectedExit);
	try {
		await prepareReviewFixture(root);
		await fixture.mockInput.pasteBracketedText("/diff");
		fixture.mockInput.pressEnter();
		await waitForReviewFrame(fixture, /\+working-anchor/u);
		fixture.mockInput.pressArrow("right");
		fixture.mockInput.pressArrow("left");
		fixture.mockInput.pressArrow("right");
		fixture.mockInput.pressTab();
		await fixture.flush();
		assert.match(fixture.captureCharFrame(), /\[验证\]/u);
		assert.doesNotMatch(fixture.captureCharFrame(), /审阅中 · Esc 返回/u);
		fixture.mockInput.pressTab();
		await waitForReviewFrame(fixture, /\+untracked-anchor/u);
		assert.doesNotMatch(fixture.captureCharFrame(), /\+working-anchor/u);

		await writeFile(join(root, "second.txt"), "after-refresh\n", "utf8");
		fixture.mockInput.pressKey("g");
		fixture.mockInput.pressKey("g");
		await waitForReviewFrame(fixture, /\+after-refresh/u);
		assert.match(fixture.captureCharFrame(), /文件 2\/2/u);
		execFileSync("git", ["-c", "core.hooksPath=disabled-test-hooks", "checkout", "-qb", "other"], { cwd: root });
		fixture.mockInput.pressArrow("left");
		await waitForReviewFrame(fixture, /工作树或分支已变化/u);
		assert.doesNotMatch(fixture.captureCharFrame(), /\+working-anchor/u);
		fixture.mockInput.pressKey("g");
		await waitForReviewFrame(fixture, /\+working-anchor/u);
		fixture.mockInput.pressKey("g");
		app.update({ gitWorkspace: { branch: "other" } });
		await fixture.flush();
		assert.doesNotMatch(fixture.captureCharFrame(), /当前 Git 工作树/u);
		assert.deepEqual(app.submissions, []);
	} finally {
		dispose();
		await fixture.dispose();
		await rm(root, { recursive: true, force: true, maxRetries: 3 });
	}
}

/** 通过真实 Git 差异在两处记录批注，确认草稿仍由用户发送 */
async function inspectDiffAndDraft(): Promise<void> {
	const root: string = await mkdtemp(join(tmpdir(), "nca-review-tui-"));
	const fixture: TestRendererSetup = await createTestRenderer({ width: 80, height: 24, kittyKeyboard: true });
	const app: LocalController = new LocalController();
	app.update({ workspaceRoot: root });
	const dispose: () => void = mountTerminal(fixture.renderer, app, unexpectedExit);
	try {
		await prepareReviewFixture(root);
		await fixture.mockInput.pasteBracketedText("/diff");
		fixture.mockInput.pressEnter();
		await waitForReviewFrame(fixture, /\+working-anchor/u);
		const compact: string = fixture.captureCharFrame();
		assert.match(compact, /当前 Git 工作树 · 文件 1\/2/u);
		assert.match(compact, /暂存 · HEAD → 索引/u);
		assert.match(compact, /未暂存 · 索引 → 工作树/u);
		assert.match(compact, /1 │ \+staged-anchor/u);
		assert.match(compact, /Esc 对话/u);
		assert.deepEqual(app.submissions, []);

		fixture.mockInput.pressKey("p");
		await waitForReviewFrame(fixture, /全文 · 已加载/u);
		assert.match(fixture.captureCharFrame(), /working-anchor/u);
		assert.doesNotMatch(fixture.captureCharFrame(), /staged-anchor/u);
		fixture.mockInput.pressEscape();
		await fixture.flush();
		assert.match(fixture.captureCharFrame(), /1 │ \+staged-anchor/u);
		fixture.mockInput.pressArrow("down");
		fixture.mockInput.pressKey("c");
		await fixture.flush();
		assert.match(fixture.captureCharFrame(), /批注 · first 文件\.txt/u);
		await fixture.mockInput.pasteBracketedText("检查暂存版本 @");
		fixture.mockInput.pressEnter();
		await fixture.flush();
		assert.match(fixture.captureCharFrame(), /Enter 将 1 条批注带回草稿/u);
		fixture.mockInput.pressKey("g");
		await waitForReviewFrame(fixture, /\+staged-anchor/u);

		fixture.resize(120, 32);
		fixture.mockInput.pressArrow("right");
		await waitForReviewFrame(fixture, /\+untracked-anchor/u);
		assert.match(fixture.captureCharFrame(), /文件 2\/2/u);
		assert.match(fixture.captureCharFrame(), /审阅中 · Esc 返回/u);
		fixture.mockInput.pressKey("p");
		await waitForReviewFrame(fixture, /全文 · 已加载/u);
		assert.match(fixture.captureCharFrame(), /untracked-anchor/u);
		fixture.resize(43, 14);
		await fixture.flush();
		fixture.mockInput.pressEscape();
		await fixture.flush();
		assert.match(fixture.captureCharFrame(), /文件 2\/2/u);
		assert.match(fixture.captureCharFrame(), /\+untracked-anchor/u);
		fixture.resize(120, 32);
		fixture.mockInput.pressKey("c");
		await fixture.mockInput.pasteBracketedText("核对新增文件");
		fixture.mockInput.pressEnter();
		await fixture.flush();
		assert.match(fixture.captureCharFrame(), /Enter 将 2 条批注带回草稿/u);
		fixture.mockInput.pressEnter();
		await fixture.flush();
		assert.doesNotMatch(fixture.captureCharFrame(), /审阅 +\[改动\]/u);
		assert.deepEqual(app.submissions, []);

		const editor: Renderable | undefined = fixture.renderer.root.findDescendantById("composer");
		assert.ok(editor instanceof TextareaRenderable);
		assert.match(editor.plainText, /first 文件\.txt/u);
		assert.match(editor.plainText, /摘录 "\+staged-anchor"/u);
		assert.match(editor.plainText, /检查暂存版本 \\u0040/u);
		assert.match(editor.plainText, /核对新增文件/u);
		fixture.mockInput.pressEnter();
		await fixture.flush();
		assert.equal(app.submissions.length, 1);
		assert.deepEqual(app.referenceInputs, []);
	} finally {
		dispose();
		await fixture.dispose();
		await rm(root, { recursive: true, force: true });
	}
}

/** 在中文光标位置插入引用，过期时原样保留，修正后再提交 */
async function selectFileReference(): Promise<void> {
	const fixture: TestRendererSetup = await createTestRenderer({ width: 90, height: 24 });
	const app: LocalController = new LocalController();
	const dispose: () => void = mountTerminal(fixture.renderer, app, unexpectedExit);
	try {
		const editor: Renderable | undefined = fixture.renderer.root.findDescendantById("composer");
		assert.ok(editor instanceof TextareaRenderable);
		await fixture.mockInput.pasteBracketedText("先🙂 后面");
		editor.gotoBufferHome();
		editor.moveCursorRight();
		editor.moveCursorRight();
		editor.moveCursorRight();
		fixture.mockInput.pressKey("@");
		await fixture.flush();
		assert.match(fixture.captureCharFrame(), /查找文件/u);
		await fixture.mockInput.pasteBracketedText("中文 路");
		await fixture.flush();
		assert.match(fixture.captureCharFrame(), /中文 路径\.ts/u);
		assert.doesNotMatch(fixture.captureCharFrame(), /README\.md/u);
		assert.match(fixture.captureCharFrame(), /文件预览/u);
		fixture.mockInput.pressEnter();
		await fixture.flush();
		const draft: string = "先🙂 @\"中文 路径.ts\":L1-L2后面";
		assert.equal(editor.plainText, draft);
		assert.deepEqual(app.submissions, []);

		app.referenceFailure = "文件引用的末行已不存在";
		const cursor: number = editor.cursorOffset;
		fixture.mockInput.pressEnter();
		await fixture.flush();
		assert.match(fixture.captureCharFrame(), /文件引用的末行已不存在/u);
		assert.equal(editor.plainText, draft);
		assert.equal(editor.cursorOffset, cursor);
		assert.deepEqual(app.submissions, []);

		app.referenceFailure = undefined;
		let release: () => void = unexpectedExit;
		/**
		 * 把旧草稿的预检结果留到改稿后再返回
		 * @param resolve 测试允许预检继续的回调
		 */
		function hold(resolve: () => void): void {
			release = resolve;
		}

		app.referenceGate = new Promise<void>(hold);
		fixture.mockInput.pressEnter();
		await fixture.flush();
		assert.match(fixture.captureCharFrame(), /正在核对文件引用/u);
		editor.gotoBufferEnd();
		await fixture.mockInput.pasteBracketedText(" 修改");
		release();
		await fixture.flush();
		assert.equal(editor.plainText, `${draft} 修改`);
		assert.deepEqual(app.submissions, []);

		fixture.mockInput.pressEnter();
		await fixture.flush();
		assert.deepEqual(app.submissions, [`${draft} 修改`]);
		assert.match(app.referenceInputs[0]?.input ?? "", /重新读取的文本/u);
		assert.equal(editor.plainText, "");
	} finally {
		dispose();
		fixture.renderer.destroy();
	}
}

/** 预检期间连续按键或切换会话和模型都不能误发当前草稿 */
async function retainStaleInput(): Promise<void> {
	const fixture: TestRendererSetup = await createTestRenderer({ width: 90, height: 24 });
	const app: LocalController = new LocalController();
	app.update({ sessionId: "one", modelRevision: 1 });
	const dispose: () => void = mountTerminal(fixture.renderer, app, unexpectedExit);
	try {
		const editor: Renderable | undefined = fixture.renderer.root.findDescendantById("composer");
		assert.ok(editor instanceof TextareaRenderable);
		const text: string = "检查 @\"中文 路径.ts\":L1-L2 结尾";
		await fixture.mockInput.pasteBracketedText(text);
		fixture.mockInput.pressArrow("left");
		const cursor: number = editor.cursorOffset;
		for (const change of [{ sessionId: "two" }, { modelRevision: 2 }, { planning: true }, { planBlocked: true }]) {
			let release: () => void = unexpectedExit;
			/**
			 * 在用户切换状态后才允许读取完成
			 * @param resolve 本次文件预检的完成通知
			 */
			function hold(resolve: () => void): void {
				release = resolve;
			}

			app.referenceGate = new Promise<void>(hold);
			fixture.mockInput.pressEnter();
			fixture.mockInput.pressEnter();
			app.update(change);
			release();
			await fixture.flush();
			assert.equal(editor.plainText, text);
			assert.equal(editor.cursorOffset, cursor);
			assert.equal(app.inputs.length, 0);
		}
	} finally {
		dispose();
		await fixture.dispose();
	}
}

/** 只有被接纳的原稿才清空，等待期间修改再还原的相同文本属于新版本 */
async function acknowledgeDraft(): Promise<void> {
	const fixture: TestRendererSetup = await createTestRenderer({ width: 90, height: 24 });
	const app: LocalController = new LocalController();
	const dispose: () => void = mountTerminal(fixture.renderer, app, unexpectedExit);
	try {
		const editor: Renderable | undefined = fixture.renderer.root.findDescendantById("composer");
		assert.ok(editor instanceof TextareaRenderable);
		const text: string = "  保留🙂原稿  ";
		await fixture.mockInput.pasteBracketedText(text);
		fixture.mockInput.pressArrow("left");
		const cursor: number = editor.cursorOffset;
		app.inputFailure = "日志写入失败";
		fixture.mockInput.pressEnter();
		app.update({ sessionSwitching: true });
		// ConPTY 将文字和 Enter 一起交付时，原生编辑器可能等切换开始后才通知文字变化
		editor.onContentChange?.({});
		assert.equal(app.inputs[0]?.signal?.aborted, false);
		app.update({ sessionId: "first", sessionSwitching: false });
		await fixture.flush();
		assert.match(fixture.captureCharFrame(), /日志写入失败/u);
		assert.equal(editor.plainText, text);
		assert.equal(editor.cursorOffset, cursor);
		app.inputFailure = undefined;
		let release: () => void = unexpectedExit;
		/**
		 * 暂缓本次确认以模拟用户继续编辑原稿
		 * @param resolve 允许控制器交付此次确认
		 */
		function hold(resolve: () => void): void {
			release = resolve;
		}

		app.inputGate = new Promise<void>(hold);
		fixture.mockInput.pressEnter();
		fixture.mockInput.pressEnter();
		assert.equal(app.inputs.length, 2);
		assert.notEqual(app.inputs[0].inputId, app.inputs[1]?.inputId);
		assert.equal(editor.plainText, text);
		await fixture.mockInput.pasteBracketedText("a");
		fixture.mockInput.pressKey("\u007f");
		release();
		await fixture.flush();
		assert.equal(editor.plainText, text);
		assert.equal(editor.cursorOffset, cursor);
		assert.equal(app.inputs[1]?.signal?.aborted, true);
		fixture.mockInput.pressEnter();
		await fixture.flush();
		assert.equal(app.inputs.length, 3);
		assert.notEqual(app.inputs[1].inputId, app.inputs[2]?.inputId);
		assert.equal(editor.plainText, "");
	} finally {
		dispose();
		await fixture.dispose();
	}
}

/** 检查 Plan 卡的自由输入、可见确认和对话草稿恢复 */
async function planChoiceInput(): Promise<void> {
	const fixture: TestRendererSetup = await createTestRenderer({ width: 80, height: 24, kittyKeyboard: true });
	const app: LocalController = new LocalController();
	const dispose: () => void = mountTerminal(fixture.renderer, app, unexpectedExit);
	try {
		const editor: Renderable | undefined = fixture.renderer.root.findDescendantById("composer");
		assert.ok(editor instanceof TextareaRenderable);
		await fixture.mockInput.pasteBracketedText("原有草稿");
		app.update({ planning: true, planBlocked: true, choice: {
			id: "question-42", title: "Plan · 等待回答", text: "请选择排序规则", options: ["按时间", "自由输入", "取消问题"],
			freeTextIndex: 1,
		} });
		fixture.mockInput.pressEnter();
		assert.deepEqual(app.selections, []);
		await fixture.flush();
		assert.match(fixture.captureCharFrame(), /请选择排序规则/u);
		fixture.mockInput.pressArrow("down");
		fixture.mockInput.pressEnter();
		await fixture.mockInput.pasteBracketedText("保留中文🙂");
		fixture.mockInput.pressEnter();
		await fixture.flush();
		assert.deepEqual(app.selections, [["question-42", 1, "保留中文🙂"]]);
		assert.equal(editor.plainText, "原有草稿");

		app.update({ planBlocked: false, failedDraft: { turnId: "round-1", text: "预算不足的输入" } });
		assert.equal(editor.plainText, "原有草稿");
		editor.setText("");
		app.update({ failedDraft: { turnId: "round-2", text: "再次核对预算" } });
		assert.equal(editor.plainText, "再次核对预算");
	} finally {
		dispose();
		await fixture.dispose();
	}
}

/** 验证窄窗口和默认尺寸的设置焦点、筛选和返回 */
async function settingsChoiceInput(): Promise<void> {
	const fixture: TestRendererSetup = await createTestRenderer({ width: 48, height: 14, kittyKeyboard: true });
	const app: LocalController = new LocalController();
	const dispose: () => void = mountTerminal(fixture.renderer, app, unexpectedExit);
	try {
		const editor: Renderable | undefined = fixture.renderer.root.findDescendantById("composer");
		assert.ok(editor instanceof TextareaRenderable);
		await fixture.mockInput.pasteBracketedText("已有草稿");
		app.update({ choice: {
			id: "settings-models", title: "设置 › 会话模型", text: "下一轮 · Primary", options: ["Primary", "二号模型"],
			menu: { back: true, filterable: true,
				items: [{ value: "OpenAI" }, { value: "DeepSeek", keywords: "secondary" }] },
		} });
		await fixture.flush();
		assert.match(fixture.captureCharFrame(), /设置 › 会话模型/u);
		assert.doesNotMatch(fixture.captureCharFrame(), /已有草稿/u);
		fixture.mockInput.pressKey("/");
		await fixture.mockInput.pasteBracketedText("no search matches");
		await fixture.flush();
		assert.match(fixture.captureCharFrame(), /没有匹配的模型/u);
		fixture.mockInput.pressEnter();
		assert.deepEqual([...app.selections], []);
		fixture.mockInput.pressEscape();
		fixture.mockInput.pressKey("/");
		await fixture.mockInput.pasteBracketedText("secondary");
		await fixture.flush();
		assert.match(fixture.captureCharFrame(), /› 二号模型\s+·\s+DeepSeek/u);
		assert.doesNotMatch(fixture.captureCharFrame(), /› Primary/u);
		fixture.resize(80, 23);
		await fixture.flush();
		assert.match(fixture.captureCharFrame(), /› 二号模型\s+·\s+DeepSeek/u);
		fixture.mockInput.pressEnter();
		assert.deepEqual([...app.selections], [["settings-models", 1, undefined]]);

		app.update({ choice: {
			id: "settings-size", title: "设置 › 修改尺寸", options: ["保存"], freeTextIndex: 0,
			menu: { back: true, editValue: "100x" },
		} });
		await fixture.flush();
		await fixture.mockInput.pasteBracketedText("30");
		fixture.mockInput.pressEnter();
		assert.deepEqual(app.selections.at(-1), ["settings-size", 0, "100x30"]);

		app.update({ choice: { id: "settings-home", title: "设置", options: ["模型"], menu: {} } });
		await fixture.flush();
		fixture.mockInput.pressEscape();
		await fixture.mockInput.pasteBracketedText("，继续编辑");
		assert.equal(editor.plainText, "已有草稿，继续编辑");
		assert.deepEqual(app.submissions, []);
	} finally {
		dispose();
		await fixture.dispose();
	}
}

/** 验证密钥输入只显示掩码，缺少密钥阻止发送并保留对话草稿 */
async function settingsSecretInput(): Promise<void> {
	const fixture: TestRendererSetup = await createTestRenderer({ width: 80, height: 23, kittyKeyboard: true });
	const app: LocalController = new LocalController();
	const dispose: () => void = mountTerminal(fixture.renderer, app, unexpectedExit);
	try {
		const composer: Renderable | undefined = fixture.renderer.root.findDescendantById("composer");
		assert.ok(composer instanceof TextareaRenderable);
		app.update({ modelError: "请在编辑网关中配置 API Key。" });
		await fixture.mockInput.pasteBracketedText("等待发送的原稿");
		fixture.mockInput.pressEnter();
		await fixture.flush();
		assert.equal(composer.plainText, "等待发送的原稿");
		assert.deepEqual(app.submissions, []);
		assert.match(fixture.captureCharFrame(), /请在编辑网关中配置 API Key/u);

		const choice: ITerminalState["choice"] = { id: "settings-key", title: "网关 › 输入 API Key", freeTextIndex: 0,
			options: ["确认输入"], menu: { secretInput: true } };
		app.update({ choice });
		await fixture.flush();
		await fixture.mockInput.pasteBracketedText("fixture-masked-keX");
		fixture.mockInput.pressBackspace();
		fixture.mockInput.pressKey("y");
		await fixture.flush();
		const frame: string = fixture.captureCharFrame();
		assert.match(frame, /••••/u);
		assert.doesNotMatch(frame, /fixture-masked/u);
		fixture.mockInput.pressEnter();
		assert.deepEqual([...app.selections], [["settings-key", 0, "fixture-masked-key"]]);
		assert.equal(composer.plainText, "等待发送的原稿");

		app.update({ choice: { ...choice, id: "settings-key-cancel" } });
		await fixture.flush();
		await fixture.mockInput.pasteBracketedText("fixture-cancel-secret");
		fixture.mockInput.pressEscape();
		app.update({ choice: { ...choice, id: "settings-key-empty" } });
		await fixture.flush();
		fixture.mockInput.pressEnter();
		assert.deepEqual(app.selections.at(-1), ["settings-key-empty", 0, ""]);
	} finally {
		dispose();
		await fixture.dispose();
	}
}

void test("OpenTUI API Key 输入支持遮罩、粘贴和取消，不覆盖待发送草稿", settingsSecretInput);
void test("OpenTUI 设置独占窄窗口，按模型 ID 筛选与编辑尺寸后恢复对话草稿", settingsChoiceInput);
void test("OpenTUI 引用预检后会话、profile、模式或待答状态改变时保留原稿光标", retainStaleInput);
void test("OpenTUI 连续 Enter 只发一次，拒收与晚到确认不清除已改稿的输入", acknowledgeDraft);
void test("OpenTUI Plan 卡只确认已显示的选项，自由回答不覆盖对话草稿", planChoiceInput);
void test("OpenTUI @ 文件选择在 Unicode 光标插入引用并保留过期草稿", selectFileReference);
void test("OpenTUI 首页提供命令与快捷键帮助，窄屏审批返回后保留草稿", startAndHelp);
void test("OpenTUI 在亮色窄屏显示欢迎页，操作入口可点击并随新会话恢复", welcomeActions);
void test("OpenTUI 四种窗口和六组色板显示同一份 Markdown、行内差异和审阅入口", visualMatrix);
void test("OpenTUI 审批独占输入并绑定已渲染的请求编号", approvalKeys);
void test("OpenTUI 保留 Unicode 草稿，Esc 依次收起菜单和工具详情再取消轮次", composeAndInspect);
void test("OpenTUI PTY 切换、resize、审批和回收彼此隔离", switchTerminalJobs);
void test("OpenTUI 跟随长对话末尾的 applyPatch 展开后直接可见真实 hunk", expandLatestPatch);
void test("OpenTUI 摘要严格按 turnId 与 operationId 展示验收结果，过期后撤下通过数", verifyReviewSummary);
void test("OpenTUI 审阅时后端结算与审批抢占，返回原工具及带引用的 Unicode 草稿", resumeDraftAfterReview);
void test("OpenTUI 渲染流式 Markdown 段落与列表，并保留定稿代码块", renderMarkdown);
void test("OpenTUI 折叠连续只读工具并保留 applyPatch、失败和待核实行", inspectToolGroups);
void test("OpenTUI 行内 patch 按真实 hunk 显示增删与冲突，/review 独立展示净变化和验收项", inspectInlinePatch);
void test("OpenTUI 浏览早期记录时维持位置，Ctrl+End 返回最新模型输出", followNewMessages);
void test("OpenTUI 的 resume 列表显示分支与未完成状态，按 Enter 提交确切 ID", pickSession);
void test("OpenTUI 在 resume 后替换旧记录，允许从只读会话使用 /new", switchSession);
void test("OpenTUI 命令菜单保留 Alt 和 Shift 快捷键，关闭面板还原草稿光标", composeWithMenu);
void test("OpenTUI 按 Ctrl+C 保留忙碌草稿，空闲退出需要两次独立按键", interruptAndExit);
void test("OpenTUI 深色、浅色及无颜色布局在 43 至 120 列保留审批选项", checkRailSizes);
void test("OpenTUI 的 /review 展示恢复证据，重跑必须确认且审批优先", reviewAndRerun);
void test("OpenTUI 打开 /review 异步刷新验收状态，原命令与重跑收据独立可查", refreshReviewEvidence);
void test("OpenTUI 的 /diff 同屏展示 Git 差异并将跨文件批注带回草稿", inspectDiffAndDraft);
void test("OpenTUI 异步 Git 差异在切换文件、Tab、重复刷新和检出新分支后按当前选择绘制", switchDuringDiff);
void test("OpenTUI 阅读 Markdown 时跨四种窗口保留查找与光标，审批和 PTY 输入不串层", readLinkedFile);
void test("OpenTUI F4 切换路径、刷新、离开和切换会话、目录、分支均丢弃晚到的读取", ignoreLatePreview);
