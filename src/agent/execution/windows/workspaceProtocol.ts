import { z } from "zod";

export const workspaceStartSchema: z.ZodObject<{
	/** 仅接受由可信监督进程发来的启动指令 */
	type: z.ZodLiteral<"start">;
	/** 已确认的会话根 */
	workspaceRoot: z.ZodString;
	/** 目标进程实际使用的工作目录 */
	cwd: z.ZodString;
	/** 可信监督进程选择的程序绝对路径 */
	program: z.ZodString;
	/** 单独传递给解释器或 shell 的原始参数 */
	args: z.ZodArray<z.ZodString>;
}> = z.strictObject({
	type: z.literal("start"),
	workspaceRoot: z.string().min(1),
	cwd: z.string().min(1),
	program: z.string().min(1),
	args: z.array(z.string()),
});

export type TWorkspaceReply = {
	/** 受限进程已进入 Job 并由 Windows 启动 */
	type: "started";
	/** 实际受限子进程的 PID */
	pid: number;
} | {
	/** 目标已结算，由监督 Job 复核进程树并排空输出 */
	type: "exited";
	/** 受限进程真实退出码 */
	exitCode: number;
} | {
	/** 受限启动或等待期间的故障 */
	type: "failed";
	/** 故障分类 */
	status: "denied" | "unavailable" | "spawn_failed";
	/** 底层之前核对出的故障原因 */
	message: string;
};

export const workspaceReplySchema: z.ZodType<TWorkspaceReply> = z.discriminatedUnion("type", [
	z.strictObject({ type: z.literal("started"), pid: z.number().int().positive() }),
	z.strictObject({ type: z.literal("exited"), exitCode: z.number().int() }),
	z.strictObject({
		type: z.literal("failed"),
		status: z.enum(["denied", "unavailable", "spawn_failed"]),
		message: z.string(),
	}),
]);

export type TWorkspaceStart = z.infer<typeof workspaceStartSchema>;
