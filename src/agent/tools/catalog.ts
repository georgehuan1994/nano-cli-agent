import type { ToolSet } from "ai";

export type TSource = "progress" | "git" | "time" | "search" | "history" | "plan" | "execution";
type TEffect = "query" | "network" | "jobs" | "launch" | "input" | "stop" | "edit" | "decision";

interface IToolPolicy {
	/** 绑定处理器所需的能力 */
	readonly source: TSource;
	/** 本轮可申请的模式 */
	readonly mode: "both" | "plan" | "implement";
	/** 副作用与查询类别 */
	readonly effect: TEffect;
	/** 交互和评估共用的选择提示 */
	readonly guidance?: string;
	/** 无状态查询返回值中用于识别成功的字段 */
	readonly evidence?: string;
}

const policies = {
	/** 获取当前运行环境的日期时间 */
	getCurrentDateTime: {
		source: "time",
		mode: "implement",
		effect: "query",
		evidence: "utcDateTime",
	},
	/** 在网络上进行搜索 */
	webSearch: {
		source: "search",
		mode: "implement",
		effect: "network",
		evidence: "results",
	},
	/** 查询历史记录 */
	searchHistory: {
		source: "history",
		mode: "both",
		effect: "query",
		evidence: "items",
	},
	/** 读取历史记录条目 */
	readHistoryItem: {
		source: "history",
		mode: "both",
		effect: "query",
		evidence: "text",
	},
	/** 向用户提问 */
	askUser: {
		source: "plan",
		mode: "plan",
		effect: "decision",
	},
	/** 提出计划 */
	proposePlan: {
		source: "plan",
		mode: "plan",
		effect: "decision",
	},
	/** 汇报已批准计划的实施步骤 */
	updateProgress: {
		source: "progress",
		mode: "implement",
		effect: "decision",
		guidance: "Use updateProgress after new evidence for an approved step. Follow the user's latest scope first.",
	},
	/** 读取 Git 状态或变更 */
	readGit: {
		source: "git",
		mode: "both",
		effect: "query",
		guidance: "Use readGit to inspect status or a changed path.",
	},
	/** 执行命令 */
	execCommand: {
		source: "execution",
		mode: "implement",
		effect: "launch",
		guidance: "Use execCommand to run requested commands and tests.",
	},
	/** 向标准输入写入数据 */
	writeStdin: {
		source: "execution",
		mode: "implement",
		effect: "input",
		guidance: "Before using dependent artifacts, call writeStdin with sessionId, cursor=output.nextCursor " +
			"and waitForExit=true. Check status and exitCode before the dependent call. Avoid repeated empty polls.",
	},
	/** 列出执行作业 */
	listExecutions: {
		source: "execution",
		mode: "implement",
		effect: "jobs",
	},
	/** 停止执行作业 */
	stopExecution: {
		source: "execution",
		mode: "implement",
		effect: "stop",
	},
	/** 运行代码 */
	runCode: {
		source: "execution",
		mode: "implement",
		effect: "launch",
		guidance: "Use runCode for standalone source execution.",
	},
	/** 列出文件 */
	listFiles: {
		source: "execution",
		mode: "both",
		effect: "query",
		guidance: "Use listFiles for directory listings.",
	},
	/** 按路径发现候选文件 */
	findFiles: {
		source: "execution",
		mode: "both",
		effect: "query",
		guidance: "Use findFiles with a path glob to locate implementations and nearby tests.",
	},
	/** 读取文件 */
	readFile: {
		source: "execution",
		mode: "both",
		effect: "query",
		guidance: "Use readFile for known files.",
	},
	/** 搜索文件 */
	searchFiles: {
		source: "execution",
		mode: "both",
		effect: "query",
		guidance: "Use searchFiles with glob and contextLines to trace literal matches and callers.",
	},
	/** 应用补丁 */
	applyPatch: {
		source: "execution",
		mode: "implement",
		effect: "edit",
		guidance: "Use applyPatch for file edits, creation, and deletion. Re-read changed or uncertain paths, " +
			"preserve external edits and retry only unresolved changes with unique context. Never replay applied edits.",
	},
} satisfies Record<string, IToolPolicy>;

export const toolCatalog: ReadonlyMap<string, IToolPolicy> = new Map<string, IToolPolicy>(Object.entries(policies));

/**
 * 仅相邻的无状态查询可以重叠，网络和观察作业按原顺序执行
 * @param name 本地工具名
 */
export function isParallelRead(name: string): boolean {
	return toolCatalog.get(name)?.effect === "query";
}

/**
 * 从本轮可见声明生成选择提示，不向 Plan 或无后端会话推荐不可用工具
 * @param tools 实际提供给模型的声明
 */
export function toolGuidance(tools: ToolSet): string {
	const lines: string[] = [];
	for (const [name, policy] of toolCatalog) {
		if (Object.hasOwn(tools, name) && policy.guidance !== undefined) {
			lines.push(policy.guidance);
		}
	}

	return lines.join(" ");
}

export interface IToolOutcome {
	/** 当前回交的业务结局，与是否成功收到响应分离 */
	readonly status: "已启动" | "回收中" | "待核实" | "已完成" | "通过" | "部分完成" | "失败";
	/** 已确认的进程退出码 */
	readonly exitCode?: number;
	/** 可折叠的已完成只读结果 */
	readonly readOnly?: true;
}

/**
 * 从实际输出判断完成、失败或待核实，未知工具和异常结构不会被认作成功
 * @param name 本次调用选中的工具
 * @param output 真实处理器返回的结果
 */
export function toolOutcome(name: string, output: unknown): IToolOutcome {
	const policy: IToolPolicy | undefined = toolCatalog.get(name);
	if (policy === undefined || !(output instanceof Object)) {
		return { status: "待核实" };
	}

	if (!("status" in output)) {
		const known: boolean = (policy.evidence !== undefined && Object.hasOwn(output, policy.evidence)) ||
			(policy.effect === "jobs" && Array.isArray(output)) ||
			(name === "readGit" && ("changes" in output || "diff" in output));
		return known ? { status: "已完成", readOnly: true } : { status: "待核实" };
	}

	switch (output.status) {
		case "ok":
			return policy.effect === "query" ? { status: "已完成", readOnly: true } : { status: "已完成" };
		case "binary":
		case "accepted":
		case "applied":
			return { status: "已完成" };
		case "conflict":
			return "applied" in output && Array.isArray(output.applied) && output.applied.length > 0
				? { status: "部分完成" } : { status: "失败" };
		case "exited": {
			const code: unknown = "exitCode" in output ? output.exitCode : undefined;
			return typeof code === "number" ? { status: code === 0 ? "通过" : "失败", exitCode: code } : { status: "待核实" };
		}

		case "running":
			return { status: "已启动" };
		case "stopping":
			return { status: "回收中" };
		case "stopped":
			return { status: policy.effect === "stop" ? "已完成" : "失败" };
		case "already_selected":
		case "denied":
		case "unavailable":
		case "spawn_failed":
		case "cancelled":
		case "not_found":
		case "invalid_input":
		case "timed_out":
			return { status: "失败" };
	}

	return { status: "待核实" };
}
