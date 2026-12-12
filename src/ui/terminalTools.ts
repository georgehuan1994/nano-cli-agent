import { isAbsolute, relative, sep } from "node:path";

import { bold, fg, measureEditText, type RenderContext, StyledText, type TextChunk } from "@opentui/core";

import type { IPatchEvidence } from "../agent/execution/patchEvidence.js";
import type { TPatchReceipt } from "../agent/execution/patchResult.js";
import type { IPatchConflict } from "../agent/execution/types.js";
import type { IToolMessage } from "./controller.js";
import { diffDigits, diffRows } from "./terminalDiff.js";
import { safeTerminalText } from "./terminalText.js";
import type { ITerminalTheme } from "./terminalTheme.js";
import { shortenTerminalPath } from "./terminalWelcome.js";

export interface IToolLayout {
	/** 请求所在的工作目录 */
	readonly root: string;
	/** 可供代码与工具标题使用的终端列数 */
	readonly columns: number;
	/** 与编辑器相同的宽字符计算规则 */
	readonly widthMethod: RenderContext["widthMethod"];
	/** 终端派生的前景与背景 */
	readonly theme: ITerminalTheme;
	/** 当前记录是否展示完整详情 */
	readonly expanded: boolean;
	/** 当前焦点是否落在该记录上 */
	readonly selected: boolean;
}

const verbs: ReadonlyMap<string, string> = new Map(Object.entries({
	getCurrentDateTime: "查询时间", webSearch: "搜索网页", searchHistory: "搜索历史", readHistoryItem: "读取历史",
	askUser: "询问", proposePlan: "提交计划", updateProgress: "更新进度", readGit: "查询 Git",
	execCommand: "运行", writeStdin: "操作作业", listExecutions: "列出作业", stopExecution: "停止作业",
	runCode: "执行代码", listFiles: "列出文件", findFiles: "查找", readFile: "读取", searchFiles: "搜索",
	applyPatch: "补丁",
}));

const patchLabels: Record<IPatchEvidence["kind"], string> = {
	add: "新增", delete: "删除", update: "修改", move: "移动",
};

/**
 * 即使后台按局部冲突交回，仍应明确显示取消、拒绝或结果未知
 * @param conflict 该文件未提交的实际原因
 */
function conflictLabel(conflict: IPatchConflict): string {
	return conflict.reason === "cancelled" ? "已取消" : conflict.reason === "denied" ? "已拒绝"
		: conflict.reason === "unconfirmed" ? "待核实" : "冲突";
}

/**
 * 工作区内显示相对路径，外部文件保留绝对位置，不让路径换行冒充另一条记录
 * @param root 当前会话执行根
 * @param path 提交收据中的实际路径
 */
function patchPath(root: string, path: string): string {
	const local: string = isAbsolute(path) ? relative(root, path) : path;
	const outside: boolean = local === ".." || local.startsWith(".." + sep) || isAbsolute(local);
	return safeTerminalText(outside ? path : local).replace(/[\n\t]/gu, " ");
}

/**
 * 对选中行单独着色其定位符，保留状态和路径本身的含义
 * @param selected 键盘操作是否作用于这行
 * @param theme 当前终端语义色
 */
export function toolMarker(selected: boolean, theme: ITerminalTheme): TextChunk[] {
	return selected ? [{
		__isChunk: true, text: "› ", fg: theme.selectionText, bg: theme.selection,
		attributes: theme.selectionAttributes,
	}] : [];
}

/**
 * 为已确认的文件变更生成标题，二进制文件不编造行数
 * @param proof 该次写入的实际证据
 * @param layout 当前显示约束
 */
function patchLabel(proof: IPatchEvidence, layout: IToolLayout): TextChunk[] {
	const { root, columns, widthMethod, theme, expanded }: IToolLayout = layout;
	const path: string = patchPath(root, proof.afterPath ?? proof.beforePath ?? "");
	const paths: string = proof.kind === "move" ? `${patchPath(root, proof.beforePath ?? "")} → ${path}` : path;
	const label: string = expanded ? paths : shortenTerminalPath(paths, Math.max(12, columns - 35), widthMethod);
	const chunks: TextChunk[] = [fg(theme.text)(bold(patchLabels[proof.kind])), fg(theme.text)(" " + label)];
	if (proof.additions !== undefined && proof.deletions !== undefined) {
		chunks.push(fg(theme.addition)(` +${String(proof.additions)}`), fg(theme.deletion)(` -${String(proof.deletions)}`));
	}

	if (proof.status !== "complete") {
		chunks.push(fg(theme.muted)(proof.status === "truncated" ? " · 差异已截断" : " · 二进制"));
	}

	return chunks;
}

/**
 * 将首个冲突和待核实数放在已确认文件之前，避免被长路径或多文件预览挤出
 * @param patch 真实补丁收据
 * @param layout 当前显示约束
 */
function patchWarning(patch: TPatchReceipt, layout: IToolLayout): string {
	const first: IPatchConflict | undefined = patch.conflicts[0];
	const labels: string[] = [];
	if (first !== undefined) {
		const path: string = patchPath(layout.root, first.path);
		const more: string = patch.conflicts.length > 1 ? ` 等 ${String(patch.conflicts.length)} 项` : "";
		const target: string = shortenTerminalPath(path, Math.max(12, layout.columns - 46), layout.widthMethod);
		labels.push(`${conflictLabel(first)} ${target}${more}`);
	}

	if (patch.uncertain !== undefined && patch.uncertain.length > 0) {
		labels.push(`${String(patch.uncertain.length)} 项待核实`);
	}

	if (first !== undefined && first.message !== "") {
		labels.push(shortenTerminalPath(first.message, 40, layout.widthMethod));
	}

	return labels.join(" · ");
}

/**
 * 普通作业只展示退出事实，验证结论由审阅面板的检查收据提供
 * @param message 当前运行时投影出的工具记录
 */
function outcome(message: IToolMessage): string {
	const command: boolean = message.name === "execCommand" || message.name === "runCode";
	if (message.status === "通过" || command && message.status === "已完成") {
		return message.exitCode === undefined ? "待核实" : `退出 ${String(message.exitCode)}`;
	}

	const exit: string = message.exitCode === undefined ? "" : ` (退出码 ${String(message.exitCode)})`;
	return message.status + exit;
}

/**
 * 以操作、目标和已确认状态为主，异常时直接给出最短定位依据
 * @param message 包含目标、状态和收据的工具记录
 * @param layout 当前显示约束
 */
export function toolTitle(message: IToolMessage, layout: IToolLayout): StyledText {
	const { theme, selected, expanded, columns, widthMethod }: IToolLayout = layout;
	const patch: TPatchReceipt | undefined = message.patch;
	const proofs: readonly IPatchEvidence[] = patch?.evidence ?? [];
	const warning: string = patch === undefined ? "" : patchWarning(patch, layout);
	const status: string = outcome(message);
	const active: boolean = ["执行中", "已启动", "回收中"].includes(message.status);
	const failed: boolean = !active && status !== "退出 0" && status !== "已完成";
	const chunks: TextChunk[] = [
		...toolMarker(selected, theme), fg(theme.muted)(expanded ? "↳ " : "• "),
	];
	if (proofs.length === 1 && proofs[0] !== undefined && warning === "") {
		chunks.push(...patchLabel(proofs[0], layout));
	} else {
		const verb: string = verbs.get(message.name) ?? safeTerminalText(message.name);
		let target: string = message.target ?? "";
		if (patch !== undefined) {
			target = warning !== "" ? "" : proofs.length > 1 ? `${String(proofs.length)} 个文件`
				: patchPath(layout.root, patch.applied[0] ?? "");
		}

		const limit: number = Math.max(10, columns - measureEditText(verb + status, { widthMethod }) - 8);
		chunks.push(fg(theme.text)(bold(verb)));
		if (target !== "") {
			chunks.push(fg(theme.text)(" " + shortenTerminalPath(target, limit, widthMethod)));
		}
	}

	chunks.push(fg(failed ? theme.error : active ? theme.accent : theme.muted)(" · " + status));
	if (warning !== "") {
		chunks.push(fg(theme.error)(" · " + warning));
	} else if (patch === undefined && failed && message.exitCode === undefined && message.detail !== undefined &&
		(message.detail.label === "错误" || message.status === "无法启动")) {
		// 启动失败没有进程退出码，执行器可将其原因作为输出返回，普通作业日志不据此推断失败
		const reason: string = safeTerminalText(message.detail.content).trim().split("\n", 1)[0] ?? "";
		if (reason !== "" && reason !== "无输出" && reason !== "{") {
			chunks.push(fg(theme.error)(" · " + shortenTerminalPath(reason, 48, widthMethod)));
		}
	}

	if (message.name === "applyPatch" && message.status === "待核实") {
		chunks.push(fg(theme.link)(" · /diff 查看当前工作树"));
	}

	return new StyledText(chunks);
}

type TPatchLine = IPatchEvidence["lines"][number];

/**
 * 默认只展示相邻的增删行，跳过上下文或跨 hunk 时记作下一区段
 * @param proof 一份实际写入的文件证据
 */
function changedSections(proof: IPatchEvidence): TPatchLine[][] {
	const sections: TPatchLine[][] = [];
	let current: TPatchLine[] | undefined;
	for (const line of proof.lines) {
		if (line.kind === "addition" || line.kind === "deletion") {
			if (current === undefined) {
				current = [];
				sections.push(current);
			}

			current.push(line);
		} else {
			current = undefined;
		}
	}

	return sections;
}

/**
 * 按显示行预算取一份文件的预览，展开后仍使用原始行号与上下文
 * @param rows 接收当前文件的显示行
 * @param proof 已确认文件证据
 * @param layout 当前显示约束
 * @param limit 此文件剩余的预览行数
 * @returns 尚未完整展示的区段数
 */
function appendProof(rows: TextChunk[][], proof: IPatchEvidence, layout: IToolLayout, limit: number): number {
	const { theme, expanded, columns, widthMethod }: IToolLayout = layout;
	const sections: readonly (readonly TPatchLine[])[] = expanded ? [proof.lines] : changedSections(proof);
	const digits: number = diffDigits(proof.lines);
	const path: string = proof.afterPath ?? proof.beforePath ?? "";
	const end: number = rows.length + limit;
	for (const [index, section] of sections.entries()) {
		// 跳段标记不能独占最后一行，也不能挤掉下一段的首行
		if (index > 0) {
			if (rows.length + 2 > end) {
				return sections.length - index;
			}

			rows.push([fg(theme.muted)("  ⋮")]);
		}

		for (const line of section) {
			if (rows.length >= end) {
				return sections.length - index;
			}

			const remaining: number = end - rows.length;
			for (const row of diffRows(line, digits, path, columns, widthMethod, theme, remaining + 1)) {
				if (rows.length >= end) {
					return sections.length - index;
				}

				rows.push(row);
			}
		}
	}

	return 0;
}

/**
 * 补丁正文只源自提交收据，不用请求内容、稍后的工作树或工具 stdout 拼出变更
 * @param rows 标题与可展开正文共享的显示行
 * @param patch 此次工具调用的提交收据
 * @param layout 当前显示约束
 */
function appendPatch(rows: TextChunk[][], patch: TPatchReceipt, layout: IToolLayout): void {
	const { theme, expanded, root }: IToolLayout = layout;
	const proofs: readonly IPatchEvidence[] = patch.evidence ?? [];
	const missing: Set<string> = new Set(patch.applied);
	if (expanded) {
		for (const conflict of patch.conflicts) {
			const phase: string = conflict.phase === "preflight" ? "预检" : conflict.phase === "commit" ? "提交" : "";
			const hunk: string = conflict.hunk === undefined ? "" : ` · 第 ${String(conflict.hunk)} 段`;
			const path: string = patchPath(root, conflict.path);
			const label: string = `${phase}${conflictLabel(conflict)} · ${path}${hunk}`;
			rows.push([fg(theme.error)(`${label} · ${safeTerminalText(conflict.message)}`)]);
			if (conflict.hint !== undefined) {
				rows.push([fg(theme.muted)(safeTerminalText(conflict.hint))]);
			}
		}

		for (const path of patch.unapplied ?? []) {
			rows.push([fg(theme.muted)(`未写入 · ${patchPath(root, path)}`)]);
		}

		for (const path of patch.uncertain ?? []) {
			rows.push([fg(theme.error)(`待核实 · ${patchPath(root, path)} · /diff 查看当前工作树`)]);
		}
	}

	let budget: number = expanded ? Infinity : 6;
	let hiddenFiles: number = 0;
	let hiddenSections: number = 0;
	for (const [index, proof] of proofs.entries()) {
		missing.delete(proof.beforePath ?? "");
		missing.delete(proof.afterPath ?? "");
		// 即使二进制或仅移动没有文本行，也要限制一次显示的文件标题数
		if (budget <= 0 || !expanded && index >= 6) {
			hiddenFiles++;
			continue;
		}

		if (proofs.length !== 1 || patch.conflicts.length > 0 || (patch.uncertain?.length ?? 0) > 0) {
			rows.push([fg(theme.muted)("  └ "), ...patchLabel(proof, layout)]);
		}

		const start: number = rows.length;
		hiddenSections += appendProof(rows, proof, layout, expanded ? Infinity : Math.min(3, budget));
		budget -= rows.length - start;
	}

	if (expanded) {
		for (const path of missing) {
			rows.push([fg(theme.muted)(`已写入 · ${patchPath(root, path)} · 缺少差异证据，/diff 查看当前工作树`)]);
		}
	} else if (missing.size > 0) {
		rows.push([fg(theme.muted)(`已写入 ${String(missing.size)} 项 · 缺少差异证据，/diff 查看当前工作树`)]);
	}

	const more: string[] = [];
	if (hiddenFiles > 0) {
		more.push(`${String(hiddenFiles)} 个文件`);
	}

	if (hiddenSections > 0) {
		more.push(`${String(hiddenSections)} 个区段`);
	}

	if (more.length > 0) {
		rows.push([fg(theme.muted)(`  还有 ${more.join("、")} · `), fg(theme.link)("Alt+Enter 展开")]);
	}
}

/**
 * 仅在展开时加入 API、输入与执行细节，已落盘补丁默认带有界预览
 * @param message 当前调用的原始投影
 * @param layout 当前显示约束
 */
export function toolDetails(message: IToolMessage, layout: IToolLayout): StyledText | undefined {
	const { expanded, theme }: IToolLayout = layout;
	const rows: TextChunk[][] = [];
	if (expanded) {
		const metadata: string[] = [safeTerminalText(message.name)];
		if (message.metadata !== undefined && message.metadata !== "") {
			metadata.push(safeTerminalText(message.metadata));
		}

		if (message.exitCode !== undefined) {
			metadata.push(`退出码 ${String(message.exitCode)}`);
		}

		rows.push([fg(theme.muted)(metadata.join(" · "))]);
	}

	if (message.patch !== undefined) {
		if (expanded && message.target !== undefined && message.target !== "") {
			// 展开时保留提交的输入目标，但不将请求补丁中的文本列入已生效变更
			const target: string = safeTerminalText(message.target).replace(/[\n\t]/gu, " ");
			rows.push([fg(theme.muted)("输入目标 · "), fg(theme.text)(target)]);
		}

		appendPatch(rows, message.patch, layout);
	} else if (expanded) {
		rows.push([fg(theme.muted)("输入")], [fg(theme.text)(safeTerminalText(message.input))]);
		if (message.detail !== undefined) {
			const error: boolean = message.detail.label === "错误";
			rows.push([fg(error ? theme.error : theme.muted)(message.detail.label)],
				[fg(theme.text)(safeTerminalText(message.detail.content))]);
		}
	}

	const chunks: TextChunk[] = [];
	for (const row of rows) {
		if (chunks.length !== 0) {
			chunks.push(fg(theme.text)("\n"));
		}

		chunks.push(...row);
	}

	return chunks.length === 0 ? undefined : new StyledText(chunks);
}
