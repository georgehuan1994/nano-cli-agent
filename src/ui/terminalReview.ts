import { relative, resolve } from "node:path";

import { bold, BoxRenderable, type RenderContext, ScrollBoxRenderable, t, TextRenderable } from "@opentui/core";

import type {
	IReviewTurn, ISessionReview, IVerificationEvidence, TVerificationStatus,
} from "../agent/sessions/review.js";
import { type IWorktreeReview, readWorktreeReview } from "../agent/sessions/worktreeReview.js";
import type { ITerminalTheme } from "./terminalTheme.js";
import { safeTerminalText } from "./terminalTranscript.js";

type TReviewPage = "current" | "previous" | "worktree";

interface IReviewRow {
	/** 跨界面刷新保持选中的稳定键 */
	readonly key: string;
	/** 一行内展示的状态和标题 */
	readonly title: string;
	/** 展开以后显示的实际路径、输出或诊断 */
	readonly detail: string;
	/** 文件行对应的绝对路径 */
	readonly path?: string;
	/** 验证行对应的命令证据 */
	readonly evidence?: IVerificationEvidence;
}

const pages: readonly TReviewPage[] = ["current", "previous", "worktree"];
const pageTitle: Readonly<Record<TReviewPage, string>> = {
	current: "当前轮", previous: "上一轮", worktree: "工作树",
};
const statusTitle: Readonly<Record<TVerificationStatus, string>> = {
	running: "运行中", passed: "通过", failed: "失败", spawn_failed: "启动失败", timed_out: "超时",
	cancelled: "已取消", stopped: "已停止", denied: "未授权", unavailable: "不可用", unverified: "待核实",
};

/**
 * 把审阅条目的标题限制在单个显示行中
 * @param text 来自文件路径、命令或用户输入的原始文本
 */
function singleLine(text: string): string {
	return safeTerminalText(text).replace(/[\r\n\t]/gu, " ");
}

/**
 * 整理验证状态和退出码，保留恢复出的上次运行标记
 * @param evidence 已持久化或刚收到的命令证据
 */
function verificationTitle(evidence: IVerificationEvidence): string {
	const previous: string = evidence.previousRun ? "上次运行 · " : "";
	const attempt: string = evidence.attempt === true ? "重跑 · " : "";
	const exit: string = evidence.exitCode === undefined ? "" : ` · 退出码 ${String(evidence.exitCode)}`;
	return `${previous}${attempt}${statusTitle[evidence.status]}${exit} · ${singleLine(evidence.label)}`;
}

/**
 * 格式化命令和实际执行参数，供详细记录和确认界面共用
 * @param evidence 即将查看或重新运行的证据
 */
function invocationLines(evidence: IVerificationEvidence): string[] {
	const scope: string = evidence.scope === undefined ? "" : ` · 权限 ${evidence.scope}`;
	return [evidence.label, `目录 ${evidence.cwd} · 输入 ${evidence.inputMode}${scope}`];
}

/**
 * 为当前轮或上一轮组织原请求、编辑、待核实操作和验证
 * @param turn 运行时给出的轮次证据
 * @param root 用于缩短文件路径的执行目录
 */
function turnRows(turn: IReviewTurn | undefined, root: string): IReviewRow[] {
	if (turn === undefined) {
		return [];
	}

	const rows: IReviewRow[] = [{ key: turn.id, title: `请求 · ${singleLine(turn.prompt)}`, detail: turn.prompt }];
	for (const [index, change] of turn.changes.entries()) {
		const label: string = change.state === "applied" ? "已修改" : "冲突";
		const path: string = resolve(root, change.path);
		rows.push({
			key: `change-${String(index)}-${change.path}`, path,
			title: `${label} · ${singleLine(relative(root, path))}`,
			detail: change.message === undefined ? path : `${path}\n${change.message}`,
		});
	}

	for (const pending of turn.uncertain) {
		rows.push({ key: `pending-${pending.operationId}`, title: `待核实 · ${pending.tool}`, detail: pending.detail });
	}

	for (const evidence of turn.verifications) {
		const lines: string[] = invocationLines(evidence);
		if (evidence.endedAt !== undefined) {
			lines.push(`结束 ${evidence.endedAt}`);
		}

		if (evidence.reason !== undefined) {
			lines.push(evidence.reason);
		}

		if (evidence.output !== "") {
			lines.push("", evidence.output);
		}

		if (evidence.truncated) {
			lines.push("输出记录已截断");
		}

		rows.push({
			key: `evidence-${evidence.operationId}`, title: verificationTitle(evidence), detail: lines.join("\n"), evidence,
		});
	}

	return rows;
}

/**
 * 将真实 Git XY 字段转成同时可见的暂存和未暂存状态
 * @param worktree 只读查询得到的工作树变更
 */
function worktreeRows(worktree: IWorktreeReview | undefined): IReviewRow[] {
	const rows: IReviewRow[] = [];
	for (const change of worktree?.changes ?? []) {
		const states: string[] = [];
		if (change.index === "?" && change.worktree === "?") {
			states.push("未跟踪");
		} else {
			if (change.index !== " ") {
				states.push(`暂存 ${change.index}`);
			}

			if (change.worktree !== " ") {
				states.push(`未暂存 ${change.worktree}`);
			}
		}

		const path: string = relative(worktree?.root ?? "", change.path);
		const renamed: string = change.originalPath === undefined ? "" : `\n原路径 ${change.originalPath}`;
		rows.push({
			key: `${change.index}${change.worktree}:${change.path}`,
			path: change.path, title: `${states.join(" · ")} · ${singleLine(path)}`,
			detail: `${change.path}${renamed}`,
		});
	}

	return rows;
}

/**
 * 从审阅数据提取恢复首屏的紧凑摘要
 * @param turn 本次恢复所选的最后一个轮次
 * @param root 用于显示相对路径的执行目录
 */
export function restoredReviewText(turn: IReviewTurn, root: string): string {
	let latest: IVerificationEvidence | undefined;
	for (const evidence of turn.verifications) {
		if (evidence.endedAt !== undefined && (latest?.endedAt === undefined || evidence.endedAt >= latest.endedAt)) {
			latest = evidence;
		}
	}

	const changes: string[] = [];
	for (const change of turn.changes.slice(0, 3)) {
		const label: string = change.state === "applied" ? "已修改" : "冲突";
		changes.push(`${label} ${singleLine(relative(root, resolve(root, change.path)))}`);
	}

	const pending: IReviewTurn["uncertain"][number] | undefined = turn.uncertain[0];
	return [
		`已恢复 · ${singleLine(turn.prompt)} · /review`,
		changes.length === 0 ? "暂无已确认修改" : changes.join(" · "),
		`待核实 ${String(turn.uncertain.length)}${pending === undefined ? "" : ` · ${singleLine(pending.tool)}`}`,
		latest === undefined ? "暂无已记录验证" : verificationTitle(latest),
	].join("\n");
}

/** 当前轮、上一轮及 Git 工作树共用的审阅面板 */
export class TerminalReview {
	/** 安装在主工作区输入区上方的面板 */
	public readonly view: BoxRenderable;
	/** 显示当前审阅范围及相邻范围 */
	private readonly title: TextRenderable;
	/** 显示清单、详情或确认正文 */
	private readonly list: TextRenderable;
	/** 在不移动终端输入区的情况下滚动详情 */
	private readonly scrollbar: ScrollBoxRenderable;
	/** 当前范围和条目支持的快捷键 */
	private readonly hint: TextRenderable;
	/** 在可切换范围中的位置 */
	private pageIndex: number = 0;
	/** 当前可见范围内的选中条目 */
	private index: number = 0;
	/** 终端留给面板的行数 */
	private height: number = 1;
	/** 当前范围内用于导航的记录 */
	private rows: readonly IReviewRow[] = [];
	/** 是否正在查看选中条目的详情 */
	private detail: boolean = false;
	/** 面板是否已打开，审批期间可能暂时隐藏 */
	private active: boolean = false;
	/** 确认界面中绑定的原始命令证据 */
	private pending: IVerificationEvidence | undefined;
	/** 会话启动时解析的绝对执行目录 */
	private root: string = "";
	/** 控制器提供的当前、上一轮和恢复证据 */
	private review: ISessionReview | undefined;
	/** 最近一次成功读取的工作树状态 */
	private worktree: IWorktreeReview | undefined;
	/** 用于拒绝过期工作树响应的活动请求 */
	private loading: Promise<IWorktreeReview | undefined> | undefined;
	/** 用户当前审阅动作的回执 */
	private notice: string = "";
	/** 最近一次工作树查询失败的诊断 */
	private gitError: string = "";

	/**
	 * 建立审阅清单与可独立滚动的详情区
	 * @param context 当前终端的渲染上下文
	 * @param theme 当前终端的语义色板
	 */
	public constructor(context: RenderContext, theme: ITerminalTheme) {
		this.view = new BoxRenderable(context, {
			id: "review-panel", width: "100%", flexDirection: "column", flexShrink: 0, visible: false,
			backgroundColor: theme.background,
		});
		this.title = new TextRenderable(context, { width: "100%", flexShrink: 0, truncate: true, fg: theme.accent });
		this.scrollbar = new ScrollBoxRenderable(context, {
			width: "100%", flexGrow: 1, flexBasis: 0, minHeight: 1,
			scrollbarOptions: { visible: false },
		});
		this.list = new TextRenderable(context, { width: "100%", flexShrink: 0, wrapMode: "word", fg: theme.text });
		this.hint = new TextRenderable(context, {
			width: "100%", flexShrink: 0, maxHeight: 2, wrapMode: "word", fg: theme.muted,
		});
		this.scrollbar.add(this.list);
		this.view.add(this.title);
		this.view.add(this.scrollbar);
		this.view.add(this.hint);
	}

	/** 获取已选行的真实文件路径 */
	public get path(): string | undefined {
		return this.rows[this.index]?.path;
	}

	/** 获取用于打开项目的根目录 */
	public get projectRoot(): string {
		return this.worktree?.root ?? this.root;
	}

	/** 获取当前可进入确认的验证证据 */
	public get evidence(): IVerificationEvidence | undefined {
		return this.rows[this.index]?.evidence;
	}

	/** 获取尚待确认的具体执行请求 */
	public get confirmation(): IVerificationEvidence | undefined {
		return this.pending;
	}

	/** 显示当前轮并重置之前的面板选择 */
	public open(): void {
		this.active = true;
		this.pageIndex = 0;
		this.resetSelection();
	}

	/** 收起面板并忽略当前正在读取的 Git 状态 */
	public close(): void {
		this.active = false;
		this.view.visible = false;
		this.loading = undefined;
		this.resetSelection();
	}

	/**
	 * 在模态优先级允许时更新审阅数据和可用高度
	 * @param review 控制器提供的实时及恢复证据
	 * @param root 本次启动的执行根
	 * @param allowed 当前没有优先级更高的输入面板
	 * @param height 终端剩余的可用行数
	 */
	public update(review: ISessionReview | undefined, root: string, allowed: boolean, height: number): void {
		this.review = review;
		this.root = root;
		this.height = Math.max(3, height);
		this.view.visible = this.active && allowed;
		if (this.view.visible) {
			this.refreshRows();
			this.draw();
		}
	}

	/**
	 * 在三种审阅范围间切换并读取当前工作树现场
	 * @param direction 前移或后移一个范围
	 */
	public cycle(direction: -1 | 1): void {
		this.pageIndex = (this.pageIndex + pages.length + direction) % pages.length;
		this.resetSelection();
		if (this.page === "worktree") {
			this.loadWorktree();
		}

		this.refreshRows();
		this.draw();
	}

	/**
	 * 移动审阅选择，展开时将导航键交给详情滚动
	 * @param direction 向上或向下一项
	 * @param page 是否按整屏移动
	 */
	public move(direction: -1 | 1, page: boolean): void {
		if (this.detail || this.pending !== undefined) {
			this.scrollbar.scrollBy(direction, page ? "viewport" : "step");
			return;
		}

		this.index = Math.max(0, Math.min(this.rows.length - 1, this.index + direction * (page ? this.pageSize : 1)));
		this.notice = "";
		this.draw();
	}

	/** 展开或收起当前已选行 */
	public toggleDetail(): void {
		if (this.rows[this.index] !== undefined) {
			this.detail = !this.detail;
			this.draw();
			this.scrollbar.scrollTo(0);
		}
	}

	/**
	 * 请求用户确认原命令，先显示完整执行材料
	 * @param evidence 已选的验证记录
	 */
	public requestRerun(evidence: IVerificationEvidence): void {
		this.pending = evidence;
		this.notice = "";
		this.draw();
		this.scrollbar.scrollTo(0);
	}

	/** 清除未确认的运行请求并还原清单 */
	public cancelRerun(): void {
		this.pending = undefined;
		this.draw();
		this.scrollbar.scrollTo(0);
	}

	/**
	 * 显示当前用户触发的外部打开、复制或验证反馈
	 * @param message 面向终端的短反馈
	 */
	public report(message: string): void {
		if (this.active) {
			this.notice = message;
			this.draw();
		}
	}

	/** 重新读取用户当前看到的 Git 工作树 */
	public reload(): void {
		if (this.page === "worktree") {
			this.loadWorktree();
			this.draw();
		}
	}

	/** 当前页对应的审阅范围 */
	private get page(): TReviewPage {
		return pages[this.pageIndex] ?? "current";
	}

	/** 清单中最多能完整显示的行数 */
	private get pageSize(): number {
		return Math.max(1, this.height - 3 - Number(this.notice !== ""));
	}

	/** 新范围从第一条记录开始，旧确认不会跨范围继续生效 */
	private resetSelection(): void {
		this.index = 0;
		this.detail = false;
		this.pending = undefined;
		this.notice = "";
		this.rows = [];
		this.scrollbar.scrollTo(0);
	}

	/** 维持选中行的稳定键，晚到作业结算只替换自己的结果 */
	private refreshRows(): void {
		const previous: string | undefined = this.rows[this.index]?.key;
		/**
		 * 在刷新后定位此前选中的同一条记录
		 * @param row 本次刷新得到的清单条目
		 */
		function selected(row: IReviewRow): boolean {
			return row.key === previous;
		}

		const page: TReviewPage = this.page;
		this.rows = page === "worktree" ? worktreeRows(this.worktree) : turnRows(this.review?.[page], this.root);
		const index: number = this.rows.findIndex(selected);
		if (index >= 0) {
			this.index = index;
		} else {
			this.index = Math.max(0, Math.min(this.rows.length - 1, this.index));
			this.detail = false;
		}
	}

	/** 从执行目录解析 Git 工作树，避免晚到结果更新已关闭面板 */
	private loadWorktree(): void {
		const request: Promise<IWorktreeReview> = readWorktreeReview(this.root);
		this.loading = request;
		this.worktree = undefined;
		this.gitError = "";
		this.notice = "";
		this.refreshRows();
		void this.showWorktree(request);
	}

	/**
	 * 只接受当前读取请求的结果，关闭或重新读取后忽略先前结果
	 * @param request 工作树状态的并发读取请求
	 */
	private async showWorktree(request: Promise<IWorktreeReview>): Promise<void> {
		try {
			const worktree: IWorktreeReview = await request;
			if (this.loading === request) {
				this.worktree = worktree;
			}
		} catch (error) {
			if (this.loading === request) {
				this.worktree = undefined;
				this.gitError = error instanceof Error ? error.message : "无法读取 Git 工作树";
			}
		}

		if (this.loading === request) {
			this.loading = undefined;
			if (this.page === "worktree") {
				this.refreshRows();
				this.draw();
			}
		}
	}

	/** 根据当前页和选择绘制清单、详情或执行确认 */
	private draw(): void {
		const tabs: string[] = [];
		for (const page of pages) {
			tabs.push(page === this.page ? `[${pageTitle[page]}]` : pageTitle[page]);
		}

		this.title.content = t`${bold("审阅")}  ${tabs.join(" · ")}`;
		const evidence: IVerificationEvidence | undefined = this.pending;
		const selected: IReviewRow | undefined = this.rows[this.index];
		const lines: string[] = [];
		let hint: string;
		if (evidence !== undefined) {
			lines.push("确认重新运行验证", ...invocationLines(evidence));
			hint = "Enter 确认 · Esc 返回 · PgUp/PgDn 滚动";
		} else if (this.detail && selected !== undefined) {
			lines.push(selected.title, selected.detail);
			hint = "Enter 收起 · ↑/↓ 滚动 · Esc 返回";
		} else {
			this.drawList(lines);
			hint = "Tab 切换 · ↑/↓ 选择 · Enter 详情 · Esc 返回";
		}

		const actions: string = evidence !== undefined ? "" : this.actions();
		if (actions !== "") {
			hint += `\n${actions}`;
		}

		if (this.notice !== "") {
			lines.push(this.notice);
		}

		const expanded: boolean = this.detail || evidence !== undefined;
		this.hint.content = hint;
		this.list.wrapMode = expanded ? "word" : "none";
		this.list.truncate = !expanded;
		this.list.content = safeTerminalText(lines.join("\n"));
		const rows: number = expanded ? this.height : lines.length + 3;
		this.view.height = Math.min(this.height, rows);
	}

	/**
	 * 把当前页的项目、空状态或读取状态写入可见窗口
	 * @param lines 接收当前页正文的列表
	 */
	private drawList(lines: string[]): void {
		if (this.page === "worktree" && (this.loading !== undefined || this.gitError !== "")) {
			lines.push(this.loading !== undefined ? "正在读取 Git 工作树…" : `无法读取 Git 工作树 · ${this.gitError}`);
			return;
		}

		if (this.rows.length === 0) {
			lines.push(this.page === "worktree" ? this.worktree?.hasGit === true ? "Git 工作树无变更" : "当前目录无 Git 工作树"
				: "该轮暂无记录");
			return;
		}

		const start: number = Math.max(0, Math.min(this.index - Math.floor(this.pageSize / 2),
			this.rows.length - this.pageSize));
		for (const [position, row] of this.rows.slice(start, start + this.pageSize).entries()) {
			lines.push(`${position + start === this.index ? "›" : " "} ${row.title}`);
		}
	}

	/** 显示当前条目真正可用的审阅动作 */
	private actions(): string {
		const entries: string[] = ["P 打开项目"];
		if (this.path !== undefined) {
			entries.push("O 在 VS Code 打开", "C 复制路径");
		}

		if (this.evidence?.canRerun === true) {
			entries.push("R 重跑验证");
		}

		if (this.evidence?.jobId !== undefined) {
			entries.push("S 停止作业");
		}

		if (this.page === "worktree") {
			entries.push("G 刷新");
		}

		return entries.join(" · ");
	}
}
