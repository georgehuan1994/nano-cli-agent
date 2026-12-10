import assert from "node:assert/strict";
import { test } from "node:test";

import { type CapturedSpan, RGBA } from "@opentui/core";
import { createTestRenderer, type TestRendererSetup } from "@opentui/core/testing";

import type { IExecutionSummary, IExecutionTerminal, TTerminalEvent } from "../agent/execution/types.js";
import type { IApprovalView, TApprovalDecision } from "./approvals.js";
import type { ITerminalState } from "./controller.js";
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
	public readonly decisions: IDecision[] = [];
	public cancellations: number = 0;
	public readonly terminals: Map<string, LocalPty> = new Map<string, LocalPty>();
	private listener: (() => void) | undefined;
	private state: ITerminalState = {
		messages: [{
			id: 1, role: "tool", name: "execCommand", status: "已完成", input: "fixture-input",
			detail: { label: "输出", content: "fixture-result" },
		}], liveTools: [], streamingText: undefined, model: "test-model", workspaceRoot: "E:\\专案", scope: "workspace",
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
	 */
	public submit(text: string): Promise<void> {
		this.submissions.push(text);
		return Promise.resolve();
	}

	/** 记录 Esc 并清除活动审批 */
	public cancelTurn(): void {
		this.cancellations++;
		this.update({ approval: undefined, streamingText: undefined });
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

/** 检查正式界面的首页、命令菜单、帮助及审批返回后的草稿 */
async function startAndHelp(): Promise<void> {
	const fixture: TestRendererSetup = await createTestRenderer({ width: 120, height: 32, kittyKeyboard: true });
	const app: LocalController = new LocalController();
	app.update({ messages: [] });
	const theme: ITerminalTheme = terminalTheme({ defaultBackground: "#101010", defaultForeground: "#F0F0F0" });
	const dispose: () => void = mountTerminal(fixture.renderer, app, unexpectedExit, theme);
	try {
		await fixture.renderOnce();
		const home: string = fixture.captureCharFrame();
		assert.match(home, / {2}>_ Nano CLI Agent \(v\d+\./u);
		assert.match(home, /› Ask nca to do anything/u);
		assert.match(home, /\? for shortcuts/u);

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
		fixture.mockInput.pressKey("/");
		await fixture.renderOnce();
		assert.match(fixture.captureCharFrame(), /› \/help/u);
		fixture.mockInput.pressArrow("down");
		await fixture.renderOnce();
		assert.match(fixture.captureCharFrame(), /› \/status/u);
		fixture.mockInput.pressEnter();
		await fixture.renderOnce();
		assert.match(fixture.captureCharFrame(), /Session status/u);
		fixture.mockInput.pressEscape();
		fixture.mockInput.pressKey("?");
		await fixture.renderOnce();
		assert.match(fixture.captureCharFrame(), /Keyboard shortcuts/u);
		assert.match(fixture.captureCharFrame(), /Shift\+Enter/u);
		fixture.mockInput.pressEscape();

		fixture.resize(80, 24);
		app.update({ streamingText: "" });
		await fixture.mockInput.pasteBracketedText("请保留中文草稿");
		fixture.mockInput.pressEnter();
		await fixture.renderOnce();
		assert.match(fixture.captureCharFrame(), /Draft not sent/u);
		assert.match(fixture.captureCharFrame(), /请保留中文草稿/u);
		assert.deepEqual(app.submissions, []);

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
		assert.match(fixture.captureCharFrame(), /execCommand/u);
		assert.doesNotMatch(fixture.captureCharFrame(), /fixture-result/u);
		fixture.mockInput.pressEnter({ meta: true });
		await fixture.renderOnce();
		assert.match(fixture.captureCharFrame(), /fixture-result/u);
		fixture.mockInput.pressEnter({ meta: true });
		await fixture.renderOnce();
		assert.doesNotMatch(fixture.captureCharFrame(), /fixture-result/u);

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
	const fixture: TestRendererSetup = await createTestRenderer({ width: 72, height: 20, kittyKeyboard: true });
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
		assert.deepEqual(first.sizes.at(-1), [72, 5]);
		await fixture.mockInput.pasteBracketedText("输入🙂");
		fixture.mockInput.pressKey("F7");
		fixture.mockInput.pressKey("q");
		fixture.resize(58, 18);
		await fixture.renderOnce();
		assert.match(first.writes.join(""), /输入🙂/u);
		assert.equal(second.writes.at(-1), "q");
		assert.deepEqual(second.sizes.at(-1), [58, 5]);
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

void test("OpenTUI 首页提供命令与快捷键帮助，窄屏审批返回后保留草稿", startAndHelp);
void test("OpenTUI 审批独占输入并绑定已渲染的请求编号", approvalKeys);
void test("OpenTUI 支持 Unicode 多行编辑、历史、resize 和工具折叠", composeAndInspect);
void test("OpenTUI PTY 切换、resize、审批和回收彼此隔离", switchTerminalJobs);
