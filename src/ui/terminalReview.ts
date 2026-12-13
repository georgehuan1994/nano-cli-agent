import { relative, sep } from "node:path";

import {
	BoxRenderable, fg, type MouseEvent, type RenderContext, ScrollBoxRenderable,
	TextareaRenderable, type TextChunk, TextRenderable,
} from "@opentui/core";

import type { ICheckSummary } from "../agent/sessions/checkLedger.js";
import type {
	IReviewTurn, ISessionReview, IVerificationEvidence, TVerificationStatus,
} from "../agent/sessions/review.js";
import { type ISessionWorkspace, verifyReadingWorkspace } from "../agent/sessions/workspace.js";
import {
	type IWorktreeChange, type IWorktreeDiffLine, type IWorktreeDiffSection, type IWorktreeReview,
	readWorktreeDiff, readWorktreeReview,
} from "../agent/sessions/worktreeReview.js";
import { FileActionFeedback } from "./reviewEditor.js";
import { terminalClick } from "./terminalClick.js";
import { diffDigits, diffRows, worktreeLine } from "./terminalDiff.js";
import { safeTerminalText } from "./terminalText.js";
import type { ITerminalTheme } from "./terminalTheme.js";

export type TReviewView = "changes" | "verification";
type TReviewScope = "changes" | "current" | "previous";

interface IReviewActions {
	/** 返回对话并恢复焦点 */
	readonly close: () => void;
	/** 追加批注到可编辑草稿 */
	readonly draft: (text: string) => void;
	/** 进入现有的验证执行入口 */
	readonly rerun: (evidence: IVerificationEvidence) => void;
	/** 停止当前记录对应的活动作业 */
	readonly stop: (jobId: string) => void;
	/** 在编辑器中打开文件或复制路径 */
	readonly file: (action: "open" | "copy", root: string, path: string) => Promise<string>;
	/** 阅读选中文件的工作树正文，返回时保留差异行和批注 */
	readonly preview: (path: string, workspace: ISessionWorkspace) => void;
}

interface IReviewState {
	/** 从实时事件与日志派生的可信记录 */
	readonly review: ISessionReview | undefined;
	/** CLI 的绝对执行目录 */
	readonly root: string;
	/** 没有优先级更高的面板时允许显示 */
	readonly allowed: boolean;
	/** 能否在原权限流程下重跑 */
	readonly canRerun: boolean;
	/** 能否手动停止验证作业 */
	readonly canStop: boolean;
	/** 审阅可以使用的终端宽度 */
	readonly columns: number;
	/** 审阅可以使用的终端高度 */
	readonly height: number;
}

interface IPosition {
	/** 选中的列表项下标 */
	index: number;
	/** diff 中选中的可见行或日志滚动位置 */
	line: number;
}

interface IVerificationRow {
	/** 区分同一轮的原运行和重跑 */
	readonly id: string;
	/** 可直接扫描的命令和状态 */
	readonly label: string;
	/** 概要行以外的实际验证记录 */
	readonly evidence?: IVerificationEvidence;
}

interface IDiffRow {
	/** 按终端显示宽度拆分的代码和行号，独立于定位标记 */
	readonly chunks: TextChunk[];
	/** Diff 颜色及批注引用所用的原始行 */
	readonly line?: IWorktreeDiffLine;
	/** 该行所属的 Git 比较分段 */
	readonly section?: IWorktreeDiffSection["kind"];
}

interface ICommentAnchor {
	/** 从 Git 根目录计算的路径 */
	readonly path: string;
	/** 旧版本所在路径，重命名时使用 */
	readonly originalPath?: string;
	/** 批注所见的 Git 比较分段 */
	readonly section: IWorktreeDiffSection["kind"];
	/** 比较前的行号 */
	readonly oldLine?: number;
	/** 比较后的行号 */
	readonly newLine?: number;
	/** 批注时显示的原始差异内容 */
	readonly excerpt: string;
}

interface IReviewComment {
	/** 批注保存时的版本、坐标和代码 */
	readonly anchor: ICommentAnchor;
	/** 用户写下的反馈 */
	readonly text: string;
}

interface IKeyBinding {
	/** OpenTUI 解析后的按键名称 */
	readonly key: string;
	/** 同一绑定显示在页脚的文字 */
	readonly label?: string;
	/** 本次按键对应的操作 */
	readonly run: () => void;
	/** 移动和翻页允许按住重复 */
	readonly repeat?: boolean;
}

const statusTitle: Readonly<Record<TVerificationStatus, string>> = {
	running: "运行中", passed: "已结束", failed: "失败", spawn_failed: "启动失败", timed_out: "超时",
	cancelled: "已取消", stopped: "已停止", denied: "未授权", unavailable: "不可用", unverified: "待核实",
};
const sectionTitle: Readonly<Record<IWorktreeDiffSection["kind"], string>> = {
	staged: "暂存 · HEAD → 索引", unstaged: "未暂存 · 索引 → 工作树", untracked: "未跟踪 · 新增文件",
};
const sectionStatus: Readonly<Record<IWorktreeDiffSection["status"], string>> = {
	ready: "", empty: "没有文本差异", binary: "二进制文件", conflict: "合并冲突 · 无普通差异预览",
	truncated: "差异超出预览上限",
};
const changeLabels: Readonly<Record<IReviewTurn["changes"][number]["state"], string>> = {
	applied: "已修改", conflict: "冲突", unapplied: "未写入", uncertain: "待核实",
};

/**
 * 安全显示来自路径或命令的单行文字
 * @param value 原始路径或用户文字
 */
function singleLine(value: string): string {
	return safeTerminalText(value).replace(/[\n\t]/gu, " ");
}

/**
 * 格式化实际验证状态和已记录的退出码
 * @param evidence 持久化或实时的命令记录
 */
function verificationTitle(evidence: IVerificationEvidence): string {
	const previous: string = evidence.previousRun ? "上次运行 · " : "";
	const attempt: string = evidence.attempt === true ? "重跑 · " : "";
	const exit: string = evidence.exitCode === undefined ? "" : ` · 退出码 ${String(evidence.exitCode)}`;
	const result: string = evidence.status === "passed" && evidence.exitCode === 0 ? "退出 0" :
		statusTitle[evidence.status] + exit;
	return `命令 · ${previous}${attempt}${result} · ${singleLine(evidence.label)}`;
}

/**
 * 返回读日志和确认重跑都需要展示的执行材料
 * @param evidence 当前验证记录
 */
function invocationLines(evidence: IVerificationEvidence): string[] {
	const scope: string = evidence.scope === undefined ? "" : ` · 权限 ${evidence.scope}`;
	return [evidence.label, `目录 ${evidence.cwd} · 输入 ${evidence.inputMode}${scope}`];
}

/**
 * 组织单条命令证据及工具返回的实际输出
 * @param evidence 当前选中的证据
 */
function evidenceText(evidence: IVerificationEvidence): string {
	return [
		verificationTitle(evidence), `操作 #${evidence.operationId.slice(0, 8)} · 验收结论见轮次摘要`,
		...invocationLines(evidence),
		...(evidence.endedAt === undefined ? [] : [`结束 ${evidence.endedAt}`]),
		...(evidence.reason === undefined ? [] : [evidence.reason]),
		...(evidence.output === "" ? [] : ["", evidence.output]),
		...(evidence.truncated ? ["输出记录已截断"] : []),
	].join("\n");
}

/**
 * 描述已执行的补丁，不将现场 Git 内容归入过去的轮次
 * @param change 按事实记录的路径及结果
 */
function changeTitle(change: IReviewTurn["changes"][number]): string {
	return `${changeLabels[change.state]} · ${singleLine(change.path)}` +
		(change.message === undefined ? "" : `\n${change.message}`);
}

/**
 * 展示尚未确认最终结果的操作意图
 * @param pending 未结算的操作
 */
function pendingTitle(pending: IReviewTurn["uncertain"][number]): string {
	return `${pending.tool} · ${pending.detail}`;
}

/**
 * 在验证位置展示原请求、独立验收状态、补丁记录及未结算操作
 * @param turn 正在审阅的轮次
 * @param checks 当前版本的实际验收项，上一轮不沿用新结果
 */
function turnOverview(turn: IReviewTurn | undefined, checks: readonly string[]): string {
	const report: string[] = checks.length === 0 ? [] : ["当前验收", ...checks, ""];
	if (turn === undefined) {
		return [...report, "该轮暂无验证记录"].join("\n");
	}

	const limited: boolean = (turn.limitations?.length ?? 0) > 0;
	const net: string[] = turn.netChanges?.map(singleLine) ?? [];
	if (turn.netChanges !== undefined) {
		report.push("结构化补丁净变化", ...(net.length === 0 ? [limited ? "暂无可确认的路径" : "无"] : net));
		if (limited && turn.limitations !== undefined) {
			report.push(`范围受限 · ${turn.limitations.join("、")}`);
		}

		report.push("仅按提交时的文件摘要归并 · /diff 查看当前工作树", "");
	}

	return [
		...report, "原请求", turn.prompt, "", "补丁记录",
		...(turn.changes.length === 0 ? ["暂无"] : turn.changes.map(changeTitle)),
		"", "待核实事项", ...(turn.uncertain.length === 0 ? ["暂无"] : turn.uncertain.map(pendingTitle)),
	].join("\n");
}

interface IReviewSummary {
	/** 常驻的一行轮次状态 */
	readonly title: string;
	/** 仅需额外关注时展示，不挤掉入口 */
	readonly alert: string;
}

const checkLabels: Record<ICheckSummary["state"], string> = {
	stale: "已过期", blocked: "验收受阻", failed: "验收失败", passed: "验收通过", unverified: "未验证", running: "验收中",
};

/**
 * 生成对话中的恢复、结束及预算摘要
 * @param turn 当前或已恢复的轮次
 * @param restored 是否来自本次启动时恢复的记录
 * @param checks 从实际验收收据取得的最新结果
 * @param compact 狭窄窗口优先露出结论
 */
export function reviewSummary(
	turn: IReviewTurn, restored: boolean, checks: readonly ICheckSummary[], compact: boolean,
): IReviewSummary {
	let latest: IVerificationEvidence | undefined;
	const operations: Set<string> = new Set();
	for (const item of turn.verifications) {
		operations.add(JSON.stringify([item.turnId, item.operationId]));
		if (item.endedAt !== undefined && (latest?.endedAt === undefined || item.endedAt >= latest.endedAt)) {
			latest = item;
		}
	}

	const status: string = restored ? "已恢复"
		: turn.status === "completed" ? "本轮结束" : turn.status === "cancelled" ? "本轮已取消" : "本轮停止";
	const reason: string = turn.budgetReason === "request_limit" ? "已达到 30 次模型请求上限"
		: turn.budgetReason === "activity_limit" ? "已达到 15 分钟活动时间上限" : "";
	const alerts: string[] = [];
	const paths: Set<string> = new Set();
	let conflict: IReviewTurn["changes"][number] | undefined;
	for (const change of turn.changes) {
		if (change.state === "applied") {
			paths.add(change.path);
		} else if (conflict === undefined || (conflict.state !== "conflict" && change.state === "conflict")) {
			conflict = change;
		}
	}

	const states: Map<ICheckSummary["state"], ICheckSummary> = new Map();
	let tested: ICheckSummary["tests"];
	for (const check of checks) {
		if (check.turnId !== turn.id && !operations.has(JSON.stringify([check.turnId, check.operationId]))) {
			continue;
		}

		// 只取最需关注的状态，同一状态下以最近检查为准，避免拼接不同命令的计数
		if (!states.has(check.state)) {
			states.set(check.state, check);
		}
	}

	let result: string = latest?.exitCode === 0 && latest.status === "passed" ? "退出 0" : "未验收";
	if (states.size > 0) {
		for (const key of ["stale", "failed", "blocked", "unverified", "running", "passed"] as const) {
			if (states.has(key)) {
				result = checkLabels[key];
				tested = states.get(key)?.tests;
				if (key === "stale") {
					alerts.push("已过期 · /review 核对后复验");
					tested = undefined;
				} else if (key !== "passed") {
					alerts.push(`${result} · /review 查看原因`);
				}

				break;
			}
		}
	} else if (latest !== undefined && latest.status !== "passed") {
		result = statusTitle[latest.status];
		alerts.push(verificationTitle(latest));
	}

	if (turn.uncertain.length > 0) {
		alerts.push(`待核实 ${String(turn.uncertain.length)} · /review`);
	}

	if (conflict !== undefined) {
		alerts.push(`${changeLabels[conflict.state]} ${singleLine(conflict.path)}`);
	}

	if (reason !== "") {
		alerts.unshift(`${status} · ${reason}`);
	}

	const tests: string = tested === undefined || tested.total === 0 ? "" :
		` · 用例 ${String(tested.passed)}/${String(tested.total)}`;
	const write: string = paths.size === 0 ? "" : ` · 写入 ${String(paths.size)}`;
	const heading: string = compact && status === "本轮结束" ? "结束" : status;
	return { title: `${heading} · ${result}${tests}${write}`, alert: alerts.join(" · ") };
}

/**
 * 用工作树根显示路径及该文件包含的差异分段
 * @param root Git 工作树根目录
 * @param change 一个 Git 状态项
 */
function fileLabel(root: string, change: IWorktreeChange): string {
	const untracked: boolean = change.index === "?" && change.worktree === "?";
	const labels: string[] = untracked ? ["未跟踪"] : [];
	if (!untracked && change.index !== " ") {
		labels.push(`暂存 ${change.index}`);
	}

	if (!untracked && change.worktree !== " ") {
		labels.push(`未暂存 ${change.worktree}`);
	}

	return `${singleLine(relative(root, change.path))}  ${labels.join(" · ")}`;
}

/**
 * 转义序列化材料，避免摘录或批注中的代码成为实时文件引用
 * @param value 将原样作为批注材料的字符串
 */
function quoted(value: string): string {
	return JSON.stringify(value).replace(/@/gu, "\\u0040");
}

/** 审阅覆盖对话工作区，列表、预览和操作始终共享同一选择 */
export class TerminalReview {
	/** 与对话工作区互斥显示的根视图 */
	public readonly view: BoxRenderable;
	private readonly tabs: TextRenderable;
	private readonly location: TextRenderable;
	private readonly body: BoxRenderable;
	private readonly list: BoxRenderable;
	private readonly listRows: TextRenderable[] = [];
	private readonly preview: BoxRenderable;
	private readonly patchView: BoxRenderable;
	private readonly patchRows: TextRenderable[] = [];
	private readonly log: ScrollBoxRenderable;
	private readonly logText: TextRenderable;
	private readonly hint: TextRenderable;
	private readonly actionsHint: TextRenderable;
	private readonly notice: TextRenderable;
	private readonly commentBox: BoxRenderable;
	private readonly commentTitle: TextRenderable;
	private readonly commentEditor: TextareaRenderable;
	private readonly positions: Record<TReviewScope, IPosition> = {
		changes: { index: 0, line: 0 }, current: { index: 0, line: 0 }, previous: { index: 0, line: 0 },
	};

	private readonly comments: Map<string, IReviewComment> = new Map();
	private worktree: IWorktreeReview | undefined;
	private statusRequest: AbortController | undefined;
	private diffRequest: AbortController | undefined;
	private readonly feedback: FileActionFeedback = new FileActionFeedback();
	private diffPath: string | undefined;
	private refreshPath: string | undefined;
	private sections: readonly IWorktreeDiffSection[] = [];
	private diffRows: readonly IDiffRow[] = [];
	private gitError: string = "";
	private diffError: string = "";
	private logContent: string = "";
	private logDirty: boolean = true;
	private listOffset: number = 0;
	private previewOffset: number = 0;
	private listCapacity: number = 1;
	private previewCapacity: number = 1;
	private previewWidth: number = 1;
	private readonly theme: ITerminalTheme;
	private readonly actions: IReviewActions;
	private active: boolean = false;
	private scope: TReviewScope = "current";
	private lastTurn: "current" | "previous" = "current";
	private failuresOnly: boolean = false;
	private canRerun: boolean = false;
	private canStop: boolean = false;
	private root: string = "";
	private review: ISessionReview | undefined;
	private pending: IVerificationEvidence | undefined;
	private paintedRerun: IVerificationEvidence | undefined;
	private editAnchor: ICommentAnchor | undefined;
	private readonly verificationRows: Record<"current" | "previous", readonly IVerificationRow[]> = {
		current: [], previous: [],
	};

	private columns: number = 0;
	private height: number = 0;

	/**
	 * 安装同屏列表、预览和就地批注编辑器
	 * @param context OpenTUI 渲染上下文
	 * @param theme 从当前终端得到的可读配色
	 * @param actions 向对话和权限入口发出的操作
	 */
	public constructor(context: RenderContext, theme: ITerminalTheme, actions: IReviewActions) {
		this.theme = theme;
		this.actions = actions;
		this.view = new BoxRenderable(context, {
			id: "review-panel", width: "100%", height: "100%", visible: false,
			flexDirection: "column", backgroundColor: theme.background,
		});
		this.tabs = new TextRenderable(context, { height: 1, flexShrink: 0, truncate: true, fg: theme.accent });
		this.location = new TextRenderable(context, { height: 1, flexShrink: 0, truncate: true, fg: theme.muted });
		this.body = new BoxRenderable(context, { flexGrow: 1, flexBasis: 0, minHeight: 1, overflow: "hidden" });
		this.list = new BoxRenderable(context, { id: "review-list", flexDirection: "column", flexShrink: 0 });
		this.preview = new BoxRenderable(context, {
			flexDirection: "column", flexGrow: 1, flexBasis: 0, minWidth: 1, minHeight: 1,
			onMouseScroll: this.scrollPreview.bind(this),
		});
		this.patchView = new BoxRenderable(context, { id: "review-diff", width: "100%", flexDirection: "column" });
		this.log = new ScrollBoxRenderable(context, {
			width: "100%", flexGrow: 1, flexBasis: 0, minHeight: 1, scrollbarOptions: { visible: false },
		});
		this.logText = new TextRenderable(context, { width: "100%", wrapMode: "word", flexShrink: 0, fg: theme.text });
		this.log.add(this.logText);
		this.preview.add(this.patchView);
		this.preview.add(this.log);
		this.body.add(this.list);
		this.body.add(this.preview);

		this.commentBox = new BoxRenderable(context, {
			flexDirection: "column", flexShrink: 0, height: 3, visible: false,
		});
		this.commentTitle = new TextRenderable(context, { height: 1, flexShrink: 0, truncate: true, fg: theme.accent });
		this.commentEditor = new TextareaRenderable(context, {
			id: "review-comment", height: 2, width: "100%", wrapMode: "word", textColor: theme.composerText,
			backgroundColor: theme.composer, focusedBackgroundColor: theme.composer,
		});
		this.commentBox.add(this.commentTitle);
		this.commentBox.add(this.commentEditor);

		this.notice = new TextRenderable(context, {
			height: 1, flexShrink: 0, fg: theme.accent, truncate: true, visible: false,
		});
		this.hint = new TextRenderable(context, { flexShrink: 0, maxHeight: 2, wrapMode: "word", fg: theme.muted });
		this.actionsHint = new TextRenderable(context, { flexShrink: 0, maxHeight: 2, wrapMode: "word", fg: theme.muted });
		this.view.add(this.tabs);
		this.view.add(this.location);
		this.view.add(this.body);
		this.view.add(this.commentBox);
		this.view.add(this.notice);
		this.view.add(this.hint);
		this.view.add(this.actionsHint);
	}

	/** 是否由就地编辑器接收普通输入和粘贴 */
	public get editing(): boolean {
		return this.editAnchor !== undefined;
	}

	/** 只有工作树差异使用与对话并排的布局 */
	public get showingChanges(): boolean {
		return this.active && this.scope === "changes";
	}

	/**
	 * 从命令直接进入指定工作区视图
	 * @param view 当前命令要展示的内容
	 */
	public open(view: TReviewView): void {
		this.active = true;
		this.scope = view === "changes" ? "changes" : "current";
		this.lastTurn = "current";
		this.failuresOnly = false;
		this.verificationRows.current = [];
		this.verificationRows.previous = [];
		for (const position of Object.values(this.positions)) {
			position.index = 0;
			position.line = 0;
		}

		this.logDirty = true;
	}

	/** 关闭审阅并停止尚未完成的 Git 读取 */
	public close(): void {
		this.active = false;
		this.feedback.clear();
		this.view.visible = false;
		this.cancelReads();
		this.refreshPath = undefined;
		this.diffPath = undefined;
		this.worktree = undefined;
		this.sections = [];
		this.diffRows = [];
		this.gitError = "";
		this.diffError = "";
		this.pending = undefined;
		this.paintedRerun = undefined;
		this.editAnchor = undefined;
		this.commentEditor.blur();
		this.commentBox.visible = false;
		this.notice.visible = false;
	}

	/** 会话切换时清理尚未转入原会话草稿的批注 */
	public reset(): void {
		this.close();
		this.comments.clear();
	}

	/**
	 * 读取当前终端状态并恢复审批前的列表和预览位置
	 * @param state 来自控制器和宿主布局的最新状态
	 */
	public update(state: IReviewState): void {
		const sizeChanged: boolean = state.columns !== this.columns || state.height !== this.height;
		const changed: boolean = this.review !== state.review || this.canRerun !== state.canRerun ||
			this.canStop !== state.canStop || sizeChanged;
		const wasVisible: boolean = this.view.visible;
		this.root = state.root;
		this.review = state.review;
		this.canRerun = state.canRerun;
		this.canStop = state.canStop;
		this.view.visible = this.active && state.allowed;
		if (!this.view.visible) {
			this.paintedRerun = undefined;
			this.commentEditor.blur();
			return;
		}

		if (sizeChanged) {
			this.resize(state.columns, state.height);
		}

		if (this.editing && !wasVisible) {
			this.commentEditor.focus();
		}

		if (this.scope === "changes") {
			this.ensureWorktree();
		} else if (changed || !wasVisible) {
			this.refreshVerification();
		}

		if (changed || !wasVisible) {
			this.draw();
		}
	}

	/** 重跑请求需要完整绘制一帧后才可确认 */
	public markPainted(): void {
		this.paintedRerun = this.view.visible ? this.pending : undefined;
	}

	/**
	 * 使用同一组动态绑定响应按键及生成操作提示
	 * @param key OpenTUI 中普通按键的名称
	 * @param fresh 本次是否为独立按下
	 */
	public key(key: string, fresh: boolean): void {
		for (const binding of this.bindings()) {
			if (binding.key === key && (fresh || binding.repeat === true)) {
				binding.run();
				break;
			}
		}
	}

	/**
	 * 在原位置展示验证、编辑器或 Git 查询的操作回执
	 * @param value 可显示的短反馈
	 */
	public report(value: string): void {
		this.feedback.clear();
		if (this.active) {
			this.notice.content = singleLine(value);
			this.notice.visible = value !== "";
		}
	}

	/** 当前范围的文件或证据位置 */
	private get position(): IPosition {
		return this.positions[this.scope];
	}

	/** 当前轮或上一轮独有的验证条目 */
	private get rows(): readonly IVerificationRow[] {
		return this.scope === "changes" ? [] : this.verificationRows[this.scope];
	}

	/** 当前选中的 Git 状态项 */
	private get change(): IWorktreeChange | undefined {
		return this.scope === "changes" ? this.worktree?.changes[this.position.index] : undefined;
	}

	/** 当前选中的验证命令 */
	private get evidence(): IVerificationEvidence | undefined {
		return this.scope === "changes" ? undefined : this.rows[this.position.index]?.evidence;
	}

	/** 当前选择可以安全记录批注时截取其稳定位置和内容 */
	private get anchor(): ICommentAnchor | undefined {
		return this.anchorFor(this.diffRows[this.position.line]);
	}

	/**
	 * 将换行后的屏幕行还原为原始 Git 差异坐标
	 * @param row 当前显示的一行
	 */
	private anchorFor(row: IDiffRow | undefined): ICommentAnchor | undefined {
		const change: IWorktreeChange | undefined = this.change;
		const root: string | undefined = this.worktree?.root;
		const line: IWorktreeDiffLine | undefined = row?.line;
		if (change === undefined || root === undefined || row?.section === undefined || line === undefined ||
			(line.oldLine === undefined && line.newLine === undefined)) {
			return undefined;
		}

		return {
			path: relative(root, change.path).split(sep).join("/"), section: row.section,
			...(change.originalPath === undefined ? {} :
					{ originalPath: relative(root, change.originalPath).split(sep).join("/") }),
			...(line.oldLine === undefined ? {} : { oldLine: line.oldLine }),
			...(line.newLine === undefined ? {} : { newLine: line.newLine }),
			excerpt: line.text,
		};
	}

	/**
	 * 重新分配两栏或上下布局及可见行缓存
	 * @param columns 可绘制的列
	 * @param height 可绘制的行
	 */
	private resize(columns: number, height: number): void {
		this.columns = columns;
		this.height = height;
		this.view.width = columns;
		const wide: boolean = columns >= 100;
		this.body.flexDirection = wide ? "row" : "column";
		const listWidth: number = Math.min(42, Math.floor(columns * 0.32));
		this.list.width = wide ? listWidth : "100%";
		const stackedRows: number = height < 17 ? 1 : 3;
		this.list.height = wide ? "100%" : stackedRows;
		this.list.marginRight = wide ? 2 : 0;
		this.listCapacity = wide ? Math.max(1, height - 5) : stackedRows;
		this.previewWidth = wide ? columns - listWidth - 2 : columns;
		this.previewCapacity = Math.max(1, height - 6 - (wide ? 0 : this.listCapacity));
		this.ensureRows(this.list, this.listRows, this.listCapacity, this.clickList.bind(this));
		this.ensureRows(this.patchView, this.patchRows, this.previewCapacity, this.clickDiff.bind(this));
		this.formatDiff();
	}

	/**
	 * 为可见列表位置准备固定行，点击对应当前滚动窗口
	 * @param view 放置行的容器
	 * @param rows 已有行组件
	 * @param count 本次至少需要的组件数
	 * @param select 点击行的处理函数
	 */
	private ensureRows(
		view: BoxRenderable, rows: TextRenderable[], count: number, select: (slot: number, event: MouseEvent) => void,
	): void {
		for (let index: number = rows.length; index < count; index++) {
			/** 在鼠标按下与松开之间复核滚动窗口中的原对象 */
			const identity: () => unknown = (): unknown => {
				if (!this.view.visible || this.editing || this.pending !== undefined) {
					return undefined;
				}

				if (view === this.patchView) {
					return this.diffRows[this.previewOffset + index];
				}

				const position: number = this.listOffset + index;
				return this.scope === "changes" ? this.worktree?.changes[position] : this.rows[position];
			};

			const text: TextRenderable = new TextRenderable(view.ctx, {
				height: 1, width: "100%", flexShrink: 0, truncate: true,
				onMouse: terminalClick(select.bind(undefined, index), identity),
			});
			rows.push(text);
			view.add(text);
		}
	}

	/**
	 * 鼠标点击文件或验证记录与方向键共享选择状态
	 * @param slot 屏幕列表窗口内的位置
	 * @param event 外层终端收到的鼠标事件
	 */
	private clickList(slot: number, event: MouseEvent): void {
		if (event.button === 0 && !this.editing && this.pending === undefined) {
			event.stopPropagation();
			this.select(this.listOffset + slot);
		}
	}

	/**
	 * 选择可见差异行以浏览或记录批注
	 * @param slot 当前预览窗口内的行
	 * @param event 外层终端收到的鼠标事件
	 */
	private clickDiff(slot: number, event: MouseEvent): void {
		if (event.button === 0 && !this.editing) {
			event.stopPropagation();
			this.position.line = this.previewOffset + slot;
			this.draw();
		}
	}

	/**
	 * 在差异预览中逐行滚动
	 * @param event 宿主传来的滚轮事件
	 */
	private scrollPreview(event: MouseEvent): void {
		if (this.scope !== "changes" || this.editing || event.scroll === undefined) {
			return;
		}

		if (event.scroll.direction === "up" || event.scroll.direction === "down") {
			event.stopPropagation();
			this.movePreview(event.scroll.direction === "up" ? -3 : 3);
		}
	}

	/**
	 * 选中新的文件或记录并在同屏展示预览
	 * @param index 要选中的列表下标
	 */
	private select(index: number): void {
		if (this.scope === "changes" && this.statusRequest !== undefined) {
			return;
		}

		const size: number = this.scope === "changes" ? this.worktree?.changes.length ?? 0 : this.rows.length;
		const next: number = Math.min(Math.max(0, index), Math.max(0, size - 1));
		if (this.position.index === next) {
			return;
		}

		this.position.index = next;
		this.position.line = 0;
		this.report("");
		this.logDirty = true;
		if (this.scope === "changes") {
			this.loadDiff();
		}

		this.draw();
	}

	/**
	 * 在同一预览里移动若干行，保持文件或命令选择
	 * @param delta 有方向的行数
	 */
	private movePreview(delta: number): void {
		if (this.scope === "changes") {
			this.position.line = Math.max(0, Math.min(this.diffRows.length - 1, this.position.line + delta));
			this.draw();
		} else {
			this.log.scrollBy(delta, "step");
			this.saveLogPosition();
		}
	}

	/** 保存实际滚动位置，让鼠标和键盘切换后都可返回原处 */
	private saveLogPosition(): void {
		if (this.scope !== "changes" && this.pending === undefined) {
			this.position.line = this.log.scrollTop;
		}
	}

	/** 切换改动和验证，并保留各自在列表内的位置 */
	private toggleView(): void {
		this.saveLogPosition();
		this.scope = this.scope === "changes" ? this.lastTurn : "changes";
		this.logDirty = true;
		this.report("");
		if (this.scope === "changes") {
			this.ensureWorktree();
		} else {
			this.cancelReads();
			this.refreshVerification();
		}

		this.draw();
	}

	/** 在验证页切换本轮和上一轮，使用各自的滚动位置 */
	private toggleTurn(): void {
		this.saveLogPosition();
		this.lastTurn = this.scope === "current" ? "previous" : "current";
		this.scope = this.lastTurn;
		this.logDirty = true;
		this.refreshVerification();
		this.draw();
	}

	/** 实时结算时按操作 ID 留在原记录，首次打开优先显示当前验收，未选择验收流程时显示命令 */
	private refreshVerification(): void {
		if (this.scope === "changes") {
			return;
		}

		const turn: IReviewTurn | undefined = this.review?.[this.scope];
		const selected: string | undefined = this.rows[this.position.index]?.id;
		const previous: readonly IVerificationRow[] = this.rows;
		const checks: boolean = this.scope === "current" && (this.review?.checks?.length ?? 0) > 0;
		const rows: IVerificationRow[] = turn === undefined ? [] :
				[{ id: turn.id, label: checks ? "当前验收 · 轮次摘要" : "轮次摘要" }];
		for (const evidence of turn?.verifications ?? []) {
			if (!this.failuresOnly || (evidence.status !== "passed" && evidence.status !== "running")) {
				rows.push({ id: evidence.operationId, label: verificationTitle(evidence), evidence });
			}
		}

		this.verificationRows[this.scope] = rows;
		if (previous[0]?.id !== rows[0]?.id || selected === undefined) {
			this.position.index = !checks && rows.length > 1 ? 1 : 0;
			this.position.line = 0;
			return;
		}

		for (const [index, row] of rows.entries()) {
			if (row.id === selected) {
				this.position.index = index;
				return;
			}
		}

		this.position.index = Math.min(this.position.index, Math.max(0, rows.length - 1));
		this.position.line = 0;
		this.logDirty = true;
	}

	/** 自动首次读取，失败交由用户主动刷新 */
	private ensureWorktree(): void {
		if (this.worktree === undefined && this.statusRequest === undefined && this.gitError === "") {
			this.reload();
		}
	}

	/** 离开改动页时只取消未完成的查询，返回时根据路径重新加载缺失的差异 */
	private cancelReads(): void {
		this.statusRequest?.abort();
		this.statusRequest = undefined;
		if (this.diffRequest !== undefined) {
			this.diffRequest.abort();
			this.diffRequest = undefined;
			this.diffPath = undefined;
		}
	}

	/** 只更新当前刷新请求，保留能够重新定位的原路径 */
	private reload(): void {
		this.refreshPath = this.change?.path ?? this.refreshPath;
		this.cancelReads();
		const request: AbortController = new AbortController();
		this.statusRequest = request;
		// 即使查询失败，也不能把旧分支的选择当作新工作树里的有效操作目标
		this.worktree = undefined;
		this.diffPath = undefined;
		this.sections = [];
		this.diffRows = [];
		this.diffError = "";
		this.gitError = "";
		this.report("");
		void this.loadWorktree(request, this.refreshPath);
		this.draw();
	}

	/**
	 * 载入 Git 工作树状态及当前选中文件
	 * @param request 用于取消此次读取的句柄
	 * @param path 刷新前的选择路径
	 */
	private async loadWorktree(request: AbortController, path: string | undefined): Promise<void> {
		try {
			const worktree: IWorktreeReview = await readWorktreeReview(this.root, request.signal);
			await verifyReadingWorkspace(worktree.workspace, request.signal);
			if (request.signal.aborted || this.statusRequest !== request) {
				return;
			}

			this.worktree = worktree;
			this.refreshPath = undefined;
			let index: number = 0;
			for (const [offset, change] of worktree.changes.entries()) {
				if (change.path === path) {
					index = offset;
					break;
				}
			}

			const position: IPosition = this.positions.changes;
			position.index = index;
			if (worktree.changes[index]?.path !== path) {
				position.line = 0;
			}

			this.diffPath = undefined;
			if (this.scope === "changes") {
				this.loadDiff();
			}
		} catch (error) {
			if (!request.signal.aborted) {
				this.gitError = error instanceof Error ? error.message : "无法读取 Git 工作树";
			}
		} finally {
			if (this.statusRequest === request) {
				this.statusRequest = undefined;
				this.draw();
			}
		}
	}

	/** 选择改变后中止上一文件读取，加载新选中文件 */
	private loadDiff(): void {
		const change: IWorktreeChange | undefined = this.change;
		this.diffRequest?.abort();
		this.diffRequest = undefined;
		this.diffPath = change?.path;
		this.sections = [];
		this.diffRows = [];
		this.diffError = "";
		if (change !== undefined && this.worktree !== undefined) {
			const request: AbortController = new AbortController();
			this.diffRequest = request;
			void this.readDiff(this.worktree, change, request);
		}
	}

	/**
	 * 独立读取所选文件，忽略已切换选择的结果
	 * @param worktree 产生该文件条目的工作树快照
	 * @param change 来自最近状态查询的文件
	 * @param request 此次读取的取消句柄
	 */
	private async readDiff(worktree: IWorktreeReview, change: IWorktreeChange, request: AbortController): Promise<void> {
		try {
			await verifyReadingWorkspace(worktree.workspace, request.signal);
			const sections: readonly IWorktreeDiffSection[] = await readWorktreeDiff(worktree.root, change, request.signal);
			await verifyReadingWorkspace(worktree.workspace, request.signal);
			if (!request.signal.aborted && this.diffRequest === request && this.worktree === worktree &&
				this.change === change) {
				this.sections = sections;
				this.formatDiff();
				if (this.positions.changes.line === 0) {
					for (const [index, row] of this.diffRows.entries()) {
						if (row.line?.oldLine !== undefined || row.line?.newLine !== undefined) {
							this.positions.changes.line = index;
							break;
						}
					}
				}
			}
		} catch (error) {
			if (!request.signal.aborted) {
				this.diffError = error instanceof Error ? error.message : "无法读取文件差异";
			}
		} finally {
			if (this.diffRequest === request) {
				this.diffRequest = undefined;
				this.draw();
			}
		}
	}

	/** 构建带行号的统一差异，长行换行时保留同一个批注位置 */
	private formatDiff(): void {
		const position: IPosition = this.positions.changes;
		const selected: IDiffRow | undefined = this.diffRows[position.line];
		const rows: IDiffRow[] = [];
		for (const section of this.sections) {
			const status: string = sectionStatus[section.status];
			const label: string = `── ${sectionTitle[section.kind]}${status === "" ? "" : ` · ${status}`}`;
			rows.push({ chunks: [fg(this.theme.muted)(label)] });
			const digits: number = diffDigits(section.lines);

			for (const line of section.lines) {
				if (line.kind === "header" && /^(?:diff --git |index |--- |\+\+\+ )/u.test(line.text)) {
					continue;
				}

				const path: string = this.change?.path ?? "";
				const width: number = this.previewWidth - 2;
				for (const chunks of diffRows(line, digits, path, width, this.view.ctx.widthMethod, this.theme)) {
					rows.push({ chunks, line, section: section.kind });
				}
			}
		}

		this.diffRows = rows;
		if (selected?.line !== undefined) {
			for (const [index, row] of rows.entries()) {
				if (row.line === selected.line && row.section === selected.section) {
					position.line = index;
					return;
				}
			}
		}

		position.line = Math.min(position.line, Math.max(0, rows.length - 1));
	}

	/** 根据当前选项绘制标题、列表、预览和按键栏 */
	private draw(): void {
		if (!this.view.visible) {
			return;
		}

		const changes: boolean = this.scope === "changes";
		this.tabs.content = changes ? "审阅   [改动]   验证" : "审阅   改动   [验证]";
		if (changes && this.statusRequest === undefined && this.change?.path !== this.diffPath) {
			this.loadDiff();
		}

		this.drawList();
		this.patchView.visible = changes;
		this.log.visible = !changes;
		if (changes) {
			this.drawDiff();
		} else {
			this.drawVerification();
		}

		const hints: string[] = [];
		const navigation: string[] = [];
		for (const binding of this.bindings()) {
			if (binding.label !== undefined) {
				(binding.repeat === true || binding.key === "escape" || binding.key === "tab" ? navigation : hints)
					.push(binding.label);
			}
		}

		this.hint.content = navigation.join(" · ");
		this.actionsHint.content = hints.join(" · ");
		this.actionsHint.visible = hints.length > 0;
	}

	/** 绘制可点击的文件或验证清单，选中的内容与右侧同时显示 */
	private drawList(): void {
		const size: number = this.scope === "changes" ? this.worktree?.changes.length ?? 0 : this.rows.length;
		const index: number = this.position.index;
		this.listOffset = Math.max(0, Math.min(index - Math.floor(this.listCapacity / 2), size - this.listCapacity));
		for (const [slot, item] of this.listRows.entries()) {
			const position: number = this.listOffset + slot;
			item.visible = slot < this.listCapacity && position < size;
			if (item.visible) {
				const worktree: IWorktreeReview | undefined = this.scope === "changes" ? this.worktree : undefined;
				const change: IWorktreeChange | undefined = worktree?.changes[position];
				const label: string = worktree !== undefined && change !== undefined
					? fileLabel(worktree.root, change) : this.rows[position]?.label ?? "";
				item.content = `${position === index ? "›" : " "} ${label}`;
				item.fg = position === index ? this.theme.selectionText : this.theme.muted;
				item.bg = position === index ? this.theme.selection : this.theme.background;
			}
		}
	}

	/** 在固定的文件位置下显示加载状态或选中行附近的实际差异 */
	private drawDiff(): void {
		const change: IWorktreeChange | undefined = this.change;
		const workspace: IWorktreeReview | undefined = this.worktree;
		const contents: readonly IDiffRow[] = this.diffRows.length === 0
			? [{ chunks: [fg(this.theme.text)(singleLine(this.diffNotice()))] }] : this.diffRows;
		const count: string = `文件 ${String(this.position.index + 1)}/${String(workspace?.changes.length ?? 0)}`;
		const position: string = this.diffRows.length === 0 ? "" :
			` · 行 ${String(this.position.line + 1)}/${String(this.diffRows.length)}`;
		this.location.content = change === undefined || workspace === undefined ? "当前 Git 工作树" :
			`当前 Git 工作树 · ${count}${position} · ${singleLine(relative(workspace.root, change.path))}`;
		const capacity: number = Math.max(1, this.previewCapacity - (this.editing ? 3 : 0));
		const center: number = this.position.line - Math.floor(capacity / 2);
		this.previewOffset = Math.max(0, Math.min(center, contents.length - capacity));
		for (const [slot, item] of this.patchRows.entries()) {
			const index: number = this.previewOffset + slot;
			const row: IDiffRow | undefined = contents[index];
			item.visible = slot < capacity && row !== undefined;
			if (item.visible && row !== undefined) {
				const selected: boolean = this.diffRows.length > 0 && index === this.position.line;
				const anchor: ICommentAnchor | undefined = this.comments.size === 0 ? undefined : this.anchorFor(row);
				const marked: boolean = anchor !== undefined && this.comments.has(JSON.stringify(anchor));
				item.content = worktreeLine(row.chunks, selected, marked, this.theme);
			}
		}
	}

	/** 为不可用、空白和正在载入的差异提供不同回执 */
	private diffNotice(): string {
		if (this.gitError !== "" || this.diffError !== "") {
			return `无法读取差异 · ${this.gitError === "" ? this.diffError : this.gitError}`;
		}

		if (this.statusRequest !== undefined || this.diffRequest !== undefined) {
			return "正在读取 Git 差异…";
		}

		return this.worktree?.hasGit !== true ? "当前目录无 Git 工作树 · 可在验证中查看轮次记录" :
			this.change === undefined ? "Git 工作树无变更" : "所选文件没有可显示的差异";
	}

	/** 同屏绘制验证日志或已经向用户明确呈现的重跑确认 */
	private drawVerification(): void {
		const turn: IReviewTurn | undefined = this.scope === "changes" ? undefined : this.review?.[this.scope];
		const label: string = this.scope === "previous" ? "上一轮" : "当前轮";
		const evidence: IVerificationEvidence | undefined = this.evidence;
		const selected: string = evidence === undefined ? "轮次摘要" : singleLine(evidence.label);
		const filter: string = this.failuresOnly ? "未通过" : "全部";
		const position: string = this.rows.length === 0 ? "暂无记录"
			: `${String(this.position.index + 1)}/${String(this.rows.length)} · ${selected}`;
		this.location.content = `${label} · ${filter} · ${position}`;
		let content: string;
		if (this.pending !== undefined) {
			content = ["确认重新运行验证", "", ...invocationLines(this.pending)].join("\n");
		} else if (evidence !== undefined) {
			content = evidenceText(evidence);
		} else {
			content = turnOverview(turn, this.scope === "current" ? this.review?.checks ?? [] : []);
			if (turn !== undefined && this.failuresOnly && this.rows.length === 1) {
				content = `暂无未通过的已结算命令\n\n${content}`;
			}
		}

		if (content !== this.logContent) {
			this.logContent = content;
			this.logText.content = safeTerminalText(content);
		}

		if (this.logDirty) {
			this.log.scrollTo(this.pending === undefined ? this.position.line : 0);
			this.logDirty = false;
		}
	}

	/** 只有已经显示的确认才允许提交到原权限入口 */
	private confirm(): void {
		if (this.pending !== undefined && this.paintedRerun === this.pending && this.canRerun) {
			const pending: IVerificationEvidence = this.pending;
			this.cancelConfirm();
			this.actions.rerun(pending);
		}
	}

	/** 恢复重跑确认前的日志及滚动位置 */
	private cancelConfirm(): void {
		this.pending = undefined;
		this.paintedRerun = undefined;
		this.logDirty = true;
		this.draw();
	}

	/** 展示原始命令和工作目录，再允许新一次确认键 */
	private requestRerun(): void {
		this.saveLogPosition();
		this.pending = this.evidence;
		this.paintedRerun = undefined;
		this.logDirty = true;
		this.draw();
	}

	/** 请求停止仍处于运行状态的原验证作业 */
	private stop(): void {
		const jobId: string | undefined = this.evidence?.jobId;
		if (jobId !== undefined) {
			this.actions.stop(jobId);
		}
	}

	/**
	 * 打开选中的真实文件或复制其路径
	 * @param action 哪一种本地文件操作
	 */
	private file(action: "open" | "copy" | "preview"): void {
		const change: IWorktreeChange | undefined = this.change;
		if (change !== undefined && this.worktree !== undefined) {
			if (action === "preview") {
				this.actions.preview(change.path, this.worktree.workspace);
			} else {
				const result: Promise<string> = this.actions.file(action, this.worktree.root, change.path);
				void this.feedback.show(result, this.report.bind(this));
			}
		}
	}

	/** 将当前筛选切换为全部或尚无成功结果的已结算记录 */
	private toggleFilter(): void {
		this.failuresOnly = !this.failuresOnly;
		this.refreshVerification();
		this.draw();
	}

	/** 按当前行的不可变位置打开或编辑批注 */
	private startComment(): void {
		const anchor: ICommentAnchor | undefined = this.anchor;
		if (anchor === undefined) {
			return;
		}

		this.editAnchor = anchor;
		this.commentBox.visible = true;
		const numbers: string = String(anchor.newLine ?? anchor.oldLine);
		this.commentTitle.content = `批注 · ${anchor.path} · L${numbers}`;
		this.commentEditor.setText(this.comments.get(JSON.stringify(anchor))?.text ?? "");
		this.commentEditor.gotoBufferEnd();
		this.commentEditor.focus();
		this.draw();
	}

	/** 保存用户输入，清空后保存会删除同一行的已有批注 */
	private saveComment(): void {
		const anchor: ICommentAnchor | undefined = this.editAnchor;
		if (anchor !== undefined) {
			const key: string = JSON.stringify(anchor);
			const value: string = this.commentEditor.plainText.trim();
			if (value === "") {
				this.comments.delete(key);
			} else {
				this.comments.set(key, { anchor, text: value });
			}
		}

		this.endComment();
	}

	/** 结束就地编辑并回到原差异行 */
	private endComment(): void {
		this.editAnchor = undefined;
		this.commentEditor.blur();
		this.commentBox.visible = false;
		this.draw();
	}

	/** 合并批注时的差异坐标及摘录，交回对话草稿 */
	private transferComments(): void {
		const text: string[] = ["请处理以下审阅批注。行号和代码摘录来自写批注时看到的差异。"];
		for (const { anchor, text: comment } of this.comments.values()) {
			const old: string = anchor.oldLine === undefined ? "" : `旧 L${String(anchor.oldLine)} `;
			const current: string = anchor.newLine === undefined ? "" : `新 L${String(anchor.newLine)}`;
			const original: string = anchor.originalPath === undefined ? "" : `，原路径 ${quoted(anchor.originalPath)}`;
			const excerpt: string = anchor.excerpt.length > 1_200
				? `${anchor.excerpt.slice(0, 1_200).replace(/[\uD800-\uDBFF]$/u, "")}…` : anchor.excerpt;
			text.push("", `- ${quoted(anchor.path)}${original}（${sectionTitle[anchor.section]}，${old}${current}）`,
				`  摘录 ${quoted(excerpt)}`, `  意见 ${quoted(comment)}`);
		}

		this.comments.clear();
		this.actions.draft(text.join("\n"));
	}

	/** 集中声明当前能执行的操作，按键处理与页脚共享结果 */
	private bindings(): IKeyBinding[] {
		if (this.editing) {
			return [
				{ key: "escape", label: "Esc 取消批注", run: this.endComment.bind(this) },
				{ key: "return", label: "Enter 保存批注", run: this.saveComment.bind(this) },
			];
		}

		const scroll: IKeyBinding[] = [
			{ key: "up", label: "↑↓ 浏览", run: this.movePreview.bind(this, -1), repeat: true },
			{ key: "down", run: this.movePreview.bind(this, 1), repeat: true },
			{ key: "pageup", label: "PgUp/PgDn 翻页", run: this.movePreview.bind(this, -this.previewCapacity), repeat: true },
			{ key: "pagedown", run: this.movePreview.bind(this, this.previewCapacity), repeat: true },
		];
		if (this.pending !== undefined) {
			return [
				{ key: "escape", label: "Esc 返回验证", run: this.cancelConfirm.bind(this) },
				...(this.canRerun ? [{ key: "return", label: "Enter 确认重跑", run: this.confirm.bind(this) }] : []),
				...scroll,
			];
		}

		const keys: IKeyBinding[] = [
			{ key: "escape", label: "Esc 对话", run: this.actions.close },
			{ key: "tab", label: "Tab 切换视图", run: this.toggleView.bind(this) },
			...scroll,
		];
		const items: number = this.scope === "changes" ? this.worktree?.changes.length ?? 0 : this.rows.length;
		if (items > 1 && (this.scope !== "changes" || this.statusRequest === undefined)) {
			keys.splice(2, 0,
				{ key: "left", label: "←→ 选择", run: this.select.bind(this, this.position.index - 1), repeat: true },
				{ key: "right", run: this.select.bind(this, this.position.index + 1), repeat: true });
		}

		if (this.scope === "changes") {
			if (this.change !== undefined) {
				keys.push({ key: "p", label: "P 预览", run: this.file.bind(this, "preview") });
			}

			keys.push({ key: "g", label: "G 刷新", run: this.reload.bind(this) });
			if (this.anchor !== undefined) {
				keys.push({ key: "c", label: "C 批注", run: this.startComment.bind(this) });
			}

			if (this.change !== undefined) {
				keys.push({ key: "o", label: "O 在 VS Code 打开", run: this.file.bind(this, "open") });
				keys.push({ key: "y", label: "Y 复制路径", run: this.file.bind(this, "copy") });
			}
		} else {
			keys.push({ key: "t", label: "T 切换轮次", run: this.toggleTurn.bind(this) });
			keys.push({ key: "f", label: "F 筛选", run: this.toggleFilter.bind(this) });
			if (this.canRerun && this.evidence?.canRerun === true) {
				keys.push({ key: "r", label: "R 重跑验证", run: this.requestRerun.bind(this) });
			}

			if (this.canStop && this.evidence?.jobId !== undefined) {
				keys.push({ key: "s", label: "S 停止作业", run: this.stop.bind(this) });
			}
		}

		if (this.comments.size > 0) {
			keys.unshift({ key: "return", label: `Enter 将 ${String(this.comments.size)} 条批注带回草稿`,
				run: this.transferComments.bind(this) });
		}

		return keys;
	}
}
