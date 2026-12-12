import type { ToolCallOptions } from "ai";
import { z } from "zod";

import { MAX_EXIT_WAIT_MS, MAX_WAIT_MS } from "../execution/jobs.js";
import type { ExecutionSession } from "../execution/session.js";
import type {
	IApplyPatchInput, IExecCommandInput, IExecutionCallContext, IFindFilesInput, IListFilesInput, IReadFileInput,
	IRunCodeInput, ISearchFilesInput, ISessionIdInput, IWriteStdinInput,
} from "../execution/types.js";

type TExecutionToolName = "execCommand" | "writeStdin" | "listExecutions" | "stopExecution" | "runCode" |
	"listFiles" | "findFiles" | "readFile" | "searchFiles" | "applyPatch";

/** 工具适配器需要的会话方法，可与假后端配合测试 */
export type TExecutionToolSession = Pick<ExecutionSession, "available" | "gitWorkspace" | TExecutionToolName>;

interface IExecutionToolDefinition<TInput> {
	/** 告知模型何时调用工具 */
	description: string;
	/** 校验模型提供的工具参数 */
	inputSchema: z.ZodType<TInput>;
}

interface IExecutionTool<TInput, TOutput> extends IExecutionToolDefinition<TInput> {
	/**
	 * 用当前调用上下文执行业务操作
	 * @param input 工具参数
	 * @param options AI SDK 提供的调用信息
	 */
	execute(input: TInput, options: ToolCallOptions): Promise<TOutput>;
}

type TExecutionTools = {
	/** 将每个会话方法的输入和返回类型关联到对应的 AI SDK 工具 */
	[TName in TExecutionToolName]: IExecutionTool<
		TName extends "listExecutions" ? Record<string, never> : Parameters<TExecutionToolSession[TName]>[0],
		Awaited<ReturnType<TExecutionToolSession[TName]>>
	>;
};

type TExecutionToolDefinitions = {
	/** 保留同名执行工具的输入声明，不包含执行方法 */
	[TName in TExecutionToolName]: Pick<TExecutionTools[TName], "description" | "inputSchema">;
};

/**
 * 检查文本去除首尾空白后是否仍有内容，保持原始值
 * @param text 模型提供的文本
 */
function hasContent(text: string): boolean {
	return text.trim().length > 0;
}

/**
 * 拒绝无法交给文件系统的 NUL 字符
 * @param path 模型提供的路径
 */
function hasNoNul(path: string): boolean {
	return !path.includes("\u0000");
}

const requiredText: z.ZodString = z.string().min(1).refine(hasContent, "内容不能为空或仅包含空白");
const pathText: z.ZodString = requiredText.refine(hasNoNul, "路径不能包含 NUL 字符");
const waitTime: z.ZodNumber = z.number().int().min(0).max(MAX_WAIT_MS);

const launchFields = {
	/** 用于向用户展示作业用途的说明 */
	description: requiredText.describe("一句话说明本次运行的目的"),
	/** 启动程序时的工作目录 */
	cwd: pathText.optional().describe("以工作区根为基准的相对目录或可访问的绝对目录，省略时使用工作区根"),
	/** 交回工具控制权前等待进程的毫秒数 */
	yieldTimeMs: waitTime.optional().describe("最多等待本次工具返回的毫秒数，默认 10000，超出后作业继续运行"),
	/** 程序启动后开始计时的硬超时毫秒数 */
	timeoutMs: z.number().int().positive().optional().describe("程序启动后的硬超时毫秒数，省略时没有硬超时"),
	/** 进程输入方式，PTY 需要宿主授权 */
	inputMode: z.enum(["none", "pipe", "pty"]).optional().describe("默认 none 并关闭 stdin，pipe 保留输入，pty 需要宿主授权"),
	/** 申请宿主权限的说明 */
	hostReason: requiredText.optional().describe("需要宿主权限时，说明超出工作区权限的具体原因"),
} satisfies z.ZodRawShape;

const execCommandSchema: z.ZodType<IExecCommandInput> = z.strictObject({
	command: requiredText.describe("由当前平台 shell 解释的完整命令，保留引号与换行"),
	...launchFields,
});

const runCodeSchema: z.ZodType<IRunCodeInput> = z.strictObject({
	language: z.enum(["javascript", "python"]).describe("源代码的语言"),
	source: z.string().describe("供解释器执行的原始源码"),
	...launchFields,
});

const sessionId: z.ZodString = requiredText.describe("启动或列出作业时返回的 sessionId");
const sessionIdSchema: z.ZodType<ISessionIdInput> = z.strictObject({ sessionId });

/**
 * 只有显式等待结算时允许长等待，普通增量查询仍受短等待上限约束
 * @param input 已通过字段校验的作业操作
 */
function validObservationWait(input: IWriteStdinInput): boolean {
	return input.waitForExit === true || (input.waitMs ?? 0) <= MAX_WAIT_MS;
}

const writeStdinSchema: z.ZodType<IWriteStdinInput> = z.strictObject({
	sessionId,
	chars: z.string().optional().describe("发给仍在运行的进程的原始输入，包含需要的换行。空串或省略时不会写入"),
	cursor: z.number().int().nonnegative().optional().describe("上一页返回的 nextCursor，省略时读取仍保留的最早输出"),
	waitForExit: z.boolean().optional().describe("需要命令结果时设为 true，等待本作业结算，省略 chars 和 closeStdin"),
	waitMs: z.number().int().min(0).max(MAX_EXIT_WAIT_MS).optional()
		.describe("软等待毫秒数，等待结算默认 60000、最多 900000，普通增量读取默认 0、最多 10000"),
	closeStdin: z.boolean().optional().describe("关闭管道输入，仅支持 inputMode 为 pipe 的运行中作业"),
}).refine(validObservationWait);

const listExecutionsSchema: z.ZodType<Record<string, never>> = z.strictObject({});

const directoryFields = {
	/** 起始目录相对工作区根解析，也可指定绝对目录 */
	directory: pathText.optional().describe("相对工作区根或绝对目录，默认是工作区根"),
	/** 上一页的不透明续读游标 */
	cursor: requiredText.optional().describe("上一页返回的 nextCursor，续读时保持其它查询条件不变"),
} satisfies z.ZodRawShape;

const pageLimit: z.ZodNumber = z.number().int().min(1).max(100);
const listFilesSchema: z.ZodType<IListFilesInput> = z.strictObject({
	...directoryFields,
	limit: pageLimit.optional().describe("本页最多请求的条目数，默认 50，最多 100"),
});

const pathGlob: z.ZodString = pathText.max(512).describe("相对搜索目录的 glob，使用 / 分隔，例如 **/*.test.ts");
const findFilesSchema: z.ZodType<IFindFilesInput> = z.strictObject({
	...directoryFields,
	glob: pathGlob.optional(),
	limit: pageLimit.optional().describe("本页最多返回的路径数，默认 50"),
});

const readFileSchema: z.ZodType<IReadFileInput> = z.strictObject({
	path: pathText.describe("相对工作区根或绝对文件路径"),
	startLine: z.number().int().positive().optional().describe("从 1 开始的起始行，默认 1"),
	startColumn: z.number().int().positive().optional().describe("首行的 Unicode 码点列，从 1 开始，续读传入 nextColumn"),
	maxLines: z.number().int().min(1).max(200).optional().describe("本页最多请求的行数，默认 100，最多 200"),
});

const searchFilesSchema: z.ZodType<ISearchFilesInput> = z.strictObject({
	glob: pathGlob.optional(),
	mode: z.enum(["lines", "files"]).optional().describe("默认 lines 返回命中行，files 只返回文件名"),
	contextLines: z.number().int().min(0).max(5).optional().describe("lines 模式每处命中前后各返回的行数，默认 0"),
	query: z.string().min(1).describe("按字面量查找的非空文本，保留空白并且不会作为正则表达式解析"),
	...directoryFields,
	limit: pageLimit.optional().describe("本页最多请求的匹配数，默认 20，最多 100"),
});

const applyPatchSchema: z.ZodType<IApplyPatchInput> = z.strictObject({
	patch: requiredText.describe(
		"使用 *** Begin Patch 和 *** End Patch 包围补丁，文件用 *** Add File、*** Update File 或 *** Delete File 标记",
	),
	hostReason: requiredText.optional().describe("需要写入工作区外的文件时，说明申请宿主权限的原因"),
});

/** 供生产入口和工具选择评估使用的本地工具声明 */
export const executionToolDefinitions: TExecutionToolDefinitions = {
	execCommand: { description: "执行本地 shell 命令，返回输出或可继续读取的作业 ID", inputSchema: execCommandSchema },
	writeStdin: { description: "按游标读取作业新增输出，也可写入或关闭仍可用的输入", inputSchema: writeStdinSchema },
	listExecutions: { description: "列出本会话仍在运行和近期已结束的作业", inputSchema: listExecutionsSchema },
	stopExecution: { description: "发起进程树回收，返回停止状态", inputSchema: sessionIdSchema },
	runCode: { description: "在本地解释器中运行 JavaScript 或 Python，返回输出或作业 ID", inputSchema: runCodeSchema },
	listFiles: { description: "分页列出指定目录中的文件和目录", inputSchema: listFilesSchema },
	findFiles: { description: "按路径查找文件，Git 目录包含已跟踪及未忽略的新文件", inputSchema: findFilesSchema },
	readFile: { description: "按行读取文本，长行按 nextLine 和 nextColumn 续读，二进制返回类型", inputSchema: readFileSchema },
	searchFiles: { description: "在目录中按字面量查找文件内容，用返回的游标继续", inputSchema: searchFilesSchema },
	applyPatch: { description: "按唯一上下文修改文件，返回实际差异、未执行路径、待核实路径与冲突原因", inputSchema: applyPatchSchema },
};

/**
 * 将 SDK 参数和取消信号交给会话，统一校验直接调用与模型调用
 * @param definition 工具在模型上下文中的说明与输入 schema
 * @param handler 已绑定到执行会话的方法
 */
function createExecutionTool<TInput, TOutput>(
	definition: IExecutionToolDefinition<TInput>,
	handler: (input: TInput, context: IExecutionCallContext) => TOutput | Promise<TOutput>,
): IExecutionTool<TInput, TOutput> {
	/**
	 * 校验参数后将本次工具调用交给会话
	 * @param input 工具调用参数
	 * @param options AI SDK 的调用标识与取消信号
	 */
	function execute(input: TInput, options: ToolCallOptions): Promise<TOutput> {
		return Promise.resolve(handler(definition.inputSchema.parse(input), {
			toolCallId: options.toolCallId,
			abortSignal: options.abortSignal,
		}));
	}

	return { ...definition, execute };
}

/**
 * 提供与当前执行会话绑定的命令和文件工具
 * @param session 持有作业、工作区和权限的执行会话
 * @param readLimit 读取时查询当前模型可接收的最大码点数
 */
export function createExecutionTools(session: TExecutionToolSession, readLimit?: () => number): TExecutionTools {
	/**
	 * 在模型实际调用时取得剩余预算
	 * @param input 请求的文件和行列范围
	 * @param context 当前工具调用
	 */
	function read(input: IReadFileInput, context: IExecutionCallContext): ReturnType<ExecutionSession["readFile"]> {
		return session.readFile(input, context, readLimit?.());
	}

	/** 返回运行中和近期已结算的作业摘要 */
	function list(): ReturnType<ExecutionSession["listExecutions"]> {
		return session.listExecutions();
	}

	return {
		execCommand: createExecutionTool(executionToolDefinitions.execCommand, session.execCommand.bind(session)),
		writeStdin: createExecutionTool(executionToolDefinitions.writeStdin, session.writeStdin.bind(session)),
		listExecutions: createExecutionTool(executionToolDefinitions.listExecutions, list),
		stopExecution: createExecutionTool(executionToolDefinitions.stopExecution, session.stopExecution.bind(session)),
		runCode: createExecutionTool(executionToolDefinitions.runCode, session.runCode.bind(session)),
		listFiles: createExecutionTool(executionToolDefinitions.listFiles, session.listFiles.bind(session)),
		findFiles: createExecutionTool(executionToolDefinitions.findFiles, session.findFiles.bind(session)),
		readFile: createExecutionTool(executionToolDefinitions.readFile, read),
		searchFiles: createExecutionTool(executionToolDefinitions.searchFiles, session.searchFiles.bind(session)),
		applyPatch: createExecutionTool(executionToolDefinitions.applyPatch, session.applyPatch.bind(session)),
	};
}
