import { clearLine, cursorTo } from "node:readline";

import type { TEvalSuite } from "./dataset.js";

export interface ISuiteProgress {
	/** 当前用例执行和评分完成后推进进度 */
	advance(): void;
	/** 追加套件的最终状态和已生成的报告路径 */
	finish(reportPath?: string, failed?: boolean): void;
}

/**
 * 为单个套件创建进度显示器，交互终端立即展示初始进度
 * @param suite 正在运行的评估套件
 * @param total 已校验为正数的用例总数
 * @param stream 用于输出进度的诊断流
 * @param interactive 是否在当前终端原地刷新
 */
export function createSuiteProgress(
	suite: TEvalSuite,
	total: number,
	stream: NodeJS.WritableStream & Partial<Pick<NodeJS.WriteStream, "columns">>,
	interactive: boolean,
): ISuiteProgress {
	const startedAt: number = performance.now();
	let completed: number = 0;
	let finished: boolean = false;

	/**
	 * 交互终端原地刷新，普通日志只写带状态和换行的最后一帧
	 * @param suffix 最后一帧附加的运行状态和报告路径
	 * @param failed 是否因失败而没有可用的剩余时间估计
	 */
	function render(suffix: string = "", failed: boolean = false): void {
		if (!interactive && !finished) {
			return;
		}

		const count: string = `${String(completed)}/${String(total)}`;
		const percent: string = `${String(Math.round(100 * completed / total))}%`;
		const eta: string = failed || completed === 0
			? "--"
			: `${String(Math.ceil((performance.now() - startedAt) / 1000 / completed * (total - completed)))}s`;
		const details: string = `${percent} | ETA ${eta} | ${count}`;
		// 预留末列避免终端自动折行，让下次刷新覆盖同一行
		const width: number = Math.max(0, (stream.columns ?? 80) - 1);
		// 最后一帧无需覆盖，窄终端也可以自然折行以显示全部信息
		const barWidth: number = Math.max(finished ? 1 : 0, Math.min(40, width - suite.length - details.length - 2));
		const compact: string = `${suite} ${percent} ${count}`;
		let line: string = compact.length <= width ? compact : count.slice(0, width);
		if (barWidth > 0) {
			const filled: number = Math.floor(barWidth * completed / total);
			const bar: string = "█".repeat(filled) + "░".repeat(barWidth - filled);
			line = `${suite} ${bar} ${details}`;
		}

		if (interactive) {
			cursorTo(stream, 0);
			clearLine(stream, 0);
		}

		stream.write(line + suffix);
	}

	/** 记录一条完成的用例并更新预计剩余时间 */
	function advance(): void {
		if (finished || completed === total) {
			return;
		}

		completed++;
		render();
	}

	/**
	 * 结束当前进度行，保留实际完成的用例数
	 * @param reportPath 成功写入的报告相对路径
	 * @param failed 套件是否因错误提前结束
	 */
	function finish(reportPath?: string, failed: boolean = false): void {
		if (finished) {
			return;
		}

		finished = true;
		const status: string = failed ? "失败" : "完成";
		const path: string = reportPath === undefined ? "" : `  ${reportPath}`;
		render(`  ${status}${path}\n`, failed);
	}

	render();
	return { advance, finish };
}
