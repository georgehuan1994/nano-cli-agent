/** 本地套件执行过程中需要持久化或反映在进度条上的事件 */
export interface ILocalSuiteOutput {
	/** 记录开始执行的用例，供中止报告定位失败位置 */
	beginCase: (taskId: string) => void;
	/** 标记接下来的模型请求用于裁判评分 */
	beginJudgment: () => void;
	/** 追加 Markdown，写入完成后才能开始下一阶段 */
	write: (markdown: string) => Promise<void>;
	/** 已经写入本条完整结果，可以推进套件进度 */
	completeCase: () => void;
}

/**
 * 判断本地评估是否运行在 CI 环境中
 * @param env 当前进程的环境变量
 */
export function isCI(env: NodeJS.ProcessEnv): boolean {
	return !["", "0", "false"].includes(env["CI"]?.toLowerCase() ?? "");
}
