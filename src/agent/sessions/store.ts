import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
	closeSync, constants as fsConstants, type Dirent, fsyncSync, ftruncateSync, openSync, writeFileSync, writeSync,
} from "node:fs";
import { lstat, mkdir, readdir, readFile, realpath } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

import {
	type IFutureSessionIdentity, type ISessionEvent, needsSessionVersionThree, needsSessionVersionTwo, parseSessionEvent,
	readSessionPreferences,
	SessionEventOrder, SessionFormatVersionError,
	type TSessionEventData,
} from "./events.js";
import type { IPlanState } from "./plan.js";
import type { ISessionWorkspace } from "./workspace.js";

export type { ISessionEvent, ISessionEvent as TSessionEvent, TSessionEventData } from "./events.js";
export { type ISessionWorkspace, readSessionWorkspace } from "./workspace.js";

export interface ISessionJournal {
	/** 会话目录与其中所有事件共用的稳定 ID */
	readonly id: string;
	/** 已校验并落盘的有效事件前缀 */
	readonly events: readonly ISessionEvent[];
	/** 当前不能继续写入的原因，可继续读取有效记录 */
	readonly readOnlyReason?: string | undefined;
	/**
	 * 同步追加并刷新一条事件，返回磁盘上的表示
	 * @param data 要持久化的事件业务内容
	 */
	append(data: TSessionEventData): ISessionEvent;
	/** 关闭日志并释放当前进程独占的会话 */
	close(): Promise<void>;
}

export interface ISessionSummary {
	/** 供 resume 精确定位的会话 ID */
	readonly id: string;
	/** 首次用户输入生成的单行标题 */
	readonly title: string;
	/** 最近一条有效记录的 UTC ISO 8601 时间 */
	readonly updatedAt: string;
	/** 会话创建时记录的 Git 分支 */
	readonly branch?: string | undefined;
	/** 有未结束的轮次，或最近一轮失败、取消 */
	readonly incomplete: boolean;
	/** 归档的会话仅在列表的归档视图显示 */
	readonly archived?: true;
}

export interface IRecentProject {
	/** 按真实路径区分的最近执行根 */
	readonly executionRoot: string;
	/** Git 项目对应的真实工作树根 */
	readonly gitRoot?: string | undefined;
	/** 该执行根最近一条会话活动的 UTC ISO 8601 时间 */
	readonly updatedAt: string;
}

interface IParsedLog {
	/** 通过版本、结构和序号验证的连续前缀 */
	readonly events: ISessionEvent[];
	/** 换行分隔的有效事件所占的原始字节数 */
	readonly completeBytes: number;
	/** 未以换行符结束、取得写入权后可备份的尾部 */
	readonly tail?: Buffer | undefined;
	/** 意外的完整行或未来版本导致日志不能再写 */
	readonly readOnlyReason?: string | undefined;
	/** 已识别较新格式，旧版前缀缺少输入时仍可能有可恢复的记录 */
	readonly futureVersion?: true;
	/** 首条较新记录仍能可靠核对归属时，供列表和只读打开使用 */
	readonly futureIdentity?: IFutureSessionIdentity | undefined;
}

const uuidPattern: RegExp = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const eventsName: string = "events.jsonl";
const occupiedReason: string = "会话已在另一个终端打开，当前只能查看已持久化记录。";

/** 根据当前平台读取默认会话目录 */
function defaultDirectory(): string {
	if (process.platform === "win32") {
		return join(homedir(), ".nano-cli-agent", "state");
	}

	const configured: string | undefined = process.env["XDG_STATE_HOME"];
	const stateHome: string = configured !== undefined && isAbsolute(configured)
		? configured : join(homedir(), ".local", "state");
	return join(stateHome, "nano-cli-agent");
}

/**
 * 区分预期的目录缺失与权限等访问故障
 * @param error 文件系统或 IPC 返回的异常
 * @param code 当前调用可以解释的系统错误代码
 */
function hasCode(error: unknown, code: string): boolean {
	return error instanceof Error && (error as NodeJS.ErrnoException).code === code;
}

/**
 * 以只接受普通目录的方式核对会话位置
 * @param path 状态目录下由会话 ID 拼出的绝对路径
 */
async function isSessionDirectory(path: string): Promise<boolean> {
	try {
		return (await lstat(path)).isDirectory();
	} catch (error) {
		if (hasCode(error, "ENOENT")) {
			return false;
		}

		throw error;
	}
}

/**
 * 拒绝向仅用于独占占用的本地地址发送或接收数据
 * @param socket 意外连进来的本地客户端
 */
function rejectConnection(socket: Socket): void {
	socket.destroy();
}

/**
 * 通过操作系统绑定保持独占写入权，进程终止后自动释放
 * @param stateDirectory 解析链接后的真实状态目录
 * @param id 当前会话的稳定 ID
 */
async function acquireLock(stateDirectory: string, id: string): Promise<Server | undefined> {
	const identity: string = process.platform === "win32" ? stateDirectory.toLowerCase() : stateDirectory;
	const key: string = createHash("sha256").update(identity).update("\0").update(id).digest("hex");
	const path: string = process.platform === "win32" ? `\\\\.\\pipe\\nca-session-${key}` : `\0nca-session-${key}`;
	const server: Server = createServer(rejectConnection);
	try {
		// Linux 的抽象 socket 不依赖磁盘锁文件，Windows 由同名 pipe 的首次绑定保证独占
		server.listen({ path, exclusive: true });
		await once(server, "listening");
		server.unref();
		return server;
	} catch (error) {
		if (hasCode(error, "EADDRINUSE")) {
			return undefined;
		}

		throw new Error("无法取得会话日志的写入权。", { cause: error });
	}
}

/**
 * 等待系统释放日志的绑定地址，随后其他进程可以继续写入
 * @param server 当前进程已独占的 IPC 服务器
 */
async function releaseLock(server: Server): Promise<void> {
	const closed: Promise<unknown[]> = once(server, "close");
	server.close();
	await closed;
}

/**
 * 在 Linux 上刷新目录中的新文件或子目录名
 * @param directory 包含新建目录项的目录
 */
function syncDirectory(directory: string): void {
	// Windows 的 Node 文件 API 不支持打开目录用于 fsync
	if (process.platform === "linux") {
		const descriptor: number = openSync(directory, "r");
		try {
			fsyncSync(descriptor);
		} finally {
			closeSync(descriptor);
		}
	}
}

/**
 * 保留较新格式的原始字节，只接受可核对的首条会话身份
 * @param error 解析器识别的较新版本
 * @param events 已通过本版校验的前缀
 * @param id 目录名决定的预期会话 ID
 * @param offset 前缀结束的字节位置
 */
function futureLog(error: SessionFormatVersionError, events: ISessionEvent[], id: string, offset: number): IParsedLog {
	return {
		events, completeBytes: offset, readOnlyReason: error.message, futureVersion: true,
		futureIdentity: events.length === 0 && error.identity?.sessionId === id ? error.identity : undefined,
	};
}

/**
 * 解析行及其连续性，按字节保存最后一条完整记录的结束点
 * @param bytes 读到的原始日志，可以包含尚未提交完毕的尾部
 * @param id 目录名决定的预期会话 ID
 */
function parseLog(bytes: Buffer, id: string): IParsedLog {
	const events: ISessionEvent[] = [];
	const order: SessionEventOrder = new SessionEventOrder();
	const decoder: TextDecoder = new TextDecoder("utf8", { fatal: true });
	let offset: number = 0;
	while (offset < bytes.length) {
		const end: number = bytes.indexOf(10, offset);
		if (end === -1) {
			const tail: Buffer = bytes.subarray(offset);
			try {
				parseSessionEvent(decoder.decode(tail));
			} catch (error) {
				// 新版本可能还没有写下分隔符，已能确认版本时仍不允许覆盖
				if (error instanceof SessionFormatVersionError) {
					return futureLog(error, events, id, offset);
				}
			}

			return { events, completeBytes: offset, tail };
		}

		try {
			const event: ISessionEvent = parseSessionEvent(decoder.decode(bytes.subarray(offset, end)));
			if (event.sessionId !== id || event.seq !== events.length + 1
				|| (events.length === 0) !== (event.data.type === "session.created")) {
				throw new Error("日志身份或序号不一致。");
			}

			order.record(event.data);
			events.push(event);
		} catch (error) {
			if (error instanceof SessionFormatVersionError) {
				return futureLog(error, events, id, offset);
			}

			const readOnlyReason: string = `会话日志第 ${String(events.length + 1)} 行损坏，当前只能查看已有记录。`;
			return { events, completeBytes: offset, readOnlyReason };
		}

		offset = end + 1;
	}

	return { events, completeBytes: offset };
}

/**
 * 读取已有日志快照，缺失时允许 list 跳过未创建完成的目录
 * @param directory 已核对的会话目录
 * @param id 目录名决定的预期会话 ID
 */
async function readLog(directory: string, id: string): Promise<IParsedLog | undefined> {
	const path: string = join(directory, eventsName);
	try {
		if (!(await lstat(path)).isFile()) {
			return undefined;
		}

		return parseLog(await readFile(path), id);
	} catch (error) {
		if (hasCode(error, "ENOENT")) {
			return undefined;
		}

		throw error;
	}
}

/**
 * 提取当前或较新日志中可确认的会话归属
 * @param log 日志前缀及可识别的会话身份
 */
function savedWorkspace(log: IParsedLog): ISessionWorkspace | undefined {
	const created: TSessionEventData | undefined = log.events[0]?.data;
	return created?.type === "session.created" ? created.workspace
		: log.futureIdentity?.workspace;
}

/**
 * 判定现有会话是否和当前执行根与工作树匹配
 * @param log 日志前缀及可识别的会话身份
 * @param requested 当前 CLI 的执行根和 Git 元数据
 */
function matchesWorkspace(log: IParsedLog, requested: ISessionWorkspace): boolean {
	const saved: ISessionWorkspace | undefined = savedWorkspace(log);
	// 分支和 HEAD 可变化，两个真实目录是工作区隔离的依据
	return saved?.executionRoot === requested.executionRoot && saved.gitRoot === requested.gitRoot;
}

/**
 * 从首条输入和轮次终态重建一项列表记录
 * @param log 已通过工作区匹配的完整事件前缀和身份
 */
function summarize({ events, futureIdentity, futureVersion }: IParsedLog): ISessionSummary | undefined {
	const first: ISessionEvent | undefined = events[0];
	if (first?.data.type !== "session.created") {
		return futureIdentity === undefined ? undefined : {
			id: futureIdentity.sessionId, updatedAt: futureIdentity.at, title: "较新版本的会话",
			branch: futureIdentity.workspace.branch, incomplete: true,
		};
	}

	const openTurns: Set<string> = new Set();
	let title: string | undefined;
	let lastTurn: string | undefined;
	let lastTurnCompleted: boolean = true;
	let plan: IPlanState | undefined;
	for (const { data } of events) {
		if (data.type === "plan.changed") {
			plan = data.plan;
		} else if (data.type === "turn.started") {
			if (data.approvedPlan !== undefined) {
				plan = undefined;
			}

			if (data.rerunOf !== undefined) {
				openTurns.add(data.turnId);
				continue;
			}

			title ??= Array.from(data.prompt.trim().replace(/\s+/gu, " ")).slice(0, 80).join("");
			lastTurn = data.turnId;
			openTurns.add(data.turnId);
		} else if (data.type === "turn.finished") {
			openTurns.delete(data.turnId);
			if (data.turnId === lastTurn) {
				lastTurnCompleted = data.status === "completed";
			}

			plan = data.plan ?? plan;
		}
	}

	// 旧版可能在打开界面时只写入身份事件，这类日志没有可以续接的用户输入
	if (title === undefined && futureVersion !== true && plan?.active !== true) {
		return undefined;
	}

	const { title: namedTitle, archived }: ReturnType<typeof readSessionPreferences> = readSessionPreferences(events);
	return {
		id: first.sessionId, title: namedTitle ?? (title === undefined && futureVersion === true ? "较新版本的会话"
			: title === undefined || title === "" ? "新会话" : title),
		updatedAt: events.at(-1)?.at ?? first.at,
		branch: first.data.workspace.branch, incomplete: title === undefined || plan?.active === true ||
			openTurns.size > 0 || !lastTurnCompleted,
		...(archived === true ? { archived: true } : {}),
	};
}

/**
 * 比较两项会话的最近活动时间，相同时间按 ID 固定排序
 * @param left 待排序的会话项
 * @param right 另一项会话
 */
function compareActivity(left: ISessionSummary, right: ISessionSummary): number {
	return left.updatedAt === right.updatedAt ? left.id.localeCompare(right.id)
		: right.updatedAt.localeCompare(left.updatedAt);
}

/** 持有一份有效事件前缀，并负责当前会话独占写入时使用的资源 */
class SessionJournal implements ISessionJournal {
	public readonly id: string;
	readonly #records: ISessionEvent[];
	readonly #order: SessionEventOrder = new SessionEventOrder();
	readonly #descriptor: number | undefined;
	readonly #lock: Server | undefined;
	#reason: string | undefined;
	#closing: Promise<void> | undefined;

	/**
	 * 建立可追加或只读的日志视图
	 * @param id 当前会话的 ID
	 * @param records 已验证的持久记录
	 * @param reason 无法续写时的可显示原因
	 * @param descriptor 取得写入权后打开的日志文件
	 * @param lock 当前进程已独占的 IPC 占用
	 */
	public constructor(id: string, records: ISessionEvent[], reason?: string, descriptor?: number, lock?: Server) {
		this.id = id;
		this.#records = records;
		this.#reason = reason;
		this.#descriptor = descriptor;
		this.#lock = lock;
		for (const event of records) {
			this.#order.record(event.data);
		}
	}

	/** 读取已持久化的有效事件 */
	public get events(): readonly ISessionEvent[] {
		return this.#records;
	}

	/** 获取当前会话禁止写入时的原因 */
	public get readOnlyReason(): string | undefined {
		return this.#reason;
	}

	/**
	 * 同步落盘之后才让调用方继续调度副作用
	 * @param data 需要持久化的 JSON 事件业务内容
	 */
	public append(data: TSessionEventData): ISessionEvent {
		const descriptor: number | undefined = this.#descriptor;
		if (this.#reason !== undefined || this.#closing !== undefined || descriptor === undefined) {
			throw new Error(this.#reason ?? "会话日志已经关闭。");
		}

		const seq: number = this.#records.length + 1;
		if ((seq === 1) !== (data.type === "session.created")) {
			throw new Error("会话创建记录只能写在日志开头。");
		}

		const previousVersion: ISessionEvent["version"] | undefined = this.#records.at(-1)?.version;
		const version: ISessionEvent["version"] = previousVersion === 3 || needsSessionVersionThree(data) ? 3
			: previousVersion === 2 || needsSessionVersionTwo(data) ? 2 : 1;
		const line: string = JSON.stringify({ version, sessionId: this.id, seq, at: new Date().toISOString(), data });
		const stored: ISessionEvent = parseSessionEvent(line);
		const bytes: Buffer = Buffer.from(`${line}\n`);
		this.#order.record(stored.data);
		try {
			let offset: number = 0;
			while (offset < bytes.length) {
				const written: number = writeSync(descriptor, bytes, offset, bytes.length - offset);
				if (written === 0) {
					throw new Error("写入未返回任何字节。");
				}

				offset += written;
			}

			fsyncSync(descriptor);
		} catch (error) {
			// 部分行可能已经写入，禁止在坏尾之后再写整行
			this.#reason = "会话日志写入失败，请核对工作区中的实际结果。";
			throw new Error(this.#reason, { cause: error });
		}

		this.#records.push(stored);
		return stored;
	}

	/** 等待当前日志和独占绑定都关闭 */
	public close(): Promise<void> {
		this.#closing ??= this.#release();
		return this.#closing;
	}

	/** 先关闭文件，再允许其他进程取得写入权 */
	async #release(): Promise<void> {
		try {
			if (this.#descriptor !== undefined) {
				closeSync(this.#descriptor);
			}
		} finally {
			if (this.#lock !== undefined) {
				await releaseLock(this.#lock);
			}
		}
	}
}

/**
 * 备份未完成的最后一行，再刷新修复后的原日志
 * @param directory 已取得独占写入权的会话目录
 * @param log 解析到的完整记录和待修复尾部
 */
function repairTail(directory: string, log: IParsedLog): void {
	if (log.tail !== undefined) {
		const backup: string = join(directory, `${eventsName}.tail-${randomUUID()}.bak`);
		writeFileSync(backup, log.tail, { flag: "wx", mode: 0o600, flush: true });
		syncDirectory(directory);
		// Windows 的追加句柄不能截断，修复时另开不含追加权限的句柄
		const descriptor: number = openSync(join(directory, eventsName), "r+");
		try {
			ftruncateSync(descriptor, log.completeBytes);
			fsyncSync(descriptor);
		} finally {
			closeSync(descriptor);
		}
	}
}

/** 管理本机持久会话的创建、查看与独占续写 */
export class SessionStore {
	readonly #directory: string;

	/**
	 * 选择状态目录，创建会话时才在磁盘初始化
	 * @param stateDirectory 可选的自定义目录，例如测试隔离目录
	 */
	public constructor(stateDirectory: string = defaultDirectory()) {
		this.#directory = resolve(stateDirectory);
	}

	/** 返回供诊断核对的绝对状态目录 */
	public get directory(): string {
		return this.#directory;
	}

	/**
	 * 创建会话并写入身份事件，再返回独占可写的日志
	 * @param workspace 当前执行根、工作树及 Git 状态
	 */
	public async create(workspace: ISessionWorkspace): Promise<ISessionJournal> {
		await mkdir(this.#directory, { recursive: true, mode: 0o700 });
		const root: string = await realpath(this.#directory);
		const id: string = randomUUID();
		const lock: Server | undefined = await acquireLock(root, id);
		if (lock === undefined) {
			throw new Error(occupiedReason);
		}

		const directory: string = join(root, id);
		let journal: SessionJournal | undefined;
		try {
			await mkdir(directory, { mode: 0o700 });
			const descriptor: number = openSync(join(directory, eventsName), "ax", 0o600);
			journal = new SessionJournal(id, [], undefined, descriptor, lock);
			journal.append({ type: "session.created", workspace });
			syncDirectory(directory);
			syncDirectory(root);
			return journal;
		} catch (error) {
			await (journal?.close() ?? releaseLock(lock));
			throw error;
		}
	}

	/**
	 * 打开匹配工作区的会话，占用或日志损坏时返回只读有效前缀
	 * @param workspace 当前 CLI 的执行根及 Git 信息
	 * @param id 用户指定的会话 ID
	 */
	public async open(workspace: ISessionWorkspace, id: string): Promise<ISessionJournal> {
		const directory: string = join(this.#directory, id);
		if (!uuidPattern.test(id) || !await isSessionDirectory(directory)) {
			throw new Error("找不到指定会话。");
		}

		const root: string = await realpath(this.#directory);
		const lock: Server | undefined = await acquireLock(root, id);
		let descriptor: number | undefined;
		let transferred: boolean = false;
		try {
			const log: IParsedLog | undefined = await readLog(directory, id);
			if (log === undefined || !matchesWorkspace(log, workspace)) {
				throw new Error("会话无法读取或不属于当前执行根。");
			}

			if (lock === undefined || log.readOnlyReason !== undefined) {
				return new SessionJournal(id, log.events, log.readOnlyReason ?? occupiedReason);
			}

			try {
				repairTail(directory, log);
				// 只打开已存在的日志，保证文件意外丢失时不会生成没有身份的会话
				descriptor = openSync(join(directory, eventsName), fsConstants.O_WRONLY | fsConstants.O_APPEND);
			} catch {
				return new SessionJournal(id, log.events, "无法安全续写会话日志，当前只能查看已有记录。");
			}

			const journal: SessionJournal = new SessionJournal(id, log.events, undefined, descriptor, lock);
			transferred = true;
			return journal;
		} finally {
			if (lock !== undefined && !transferred) {
				try {
					if (descriptor !== undefined) {
						closeSync(descriptor);
					}
				} finally {
					await releaseLock(lock);
				}
			}
		}
	}

	/**
	 * 从当前工作区的有效事件重建最近活动列表
	 * @param workspace 当前执行根及工作树身份
	 */
	public async list(workspace: ISessionWorkspace): Promise<ISessionSummary[]> {
		const summaries: ISessionSummary[] = [];
		for await (const log of this.#listLogs()) {
			const summary: ISessionSummary | undefined = matchesWorkspace(log, workspace) ? summarize(log) : undefined;
			if (summary !== undefined) {
				summaries.push(summary);
			}
		}

		return summaries.sort(compareActivity);
	}

	/** 按每个执行根最新的会话活动重建最近项目 */
	public async recentProjects(): Promise<IRecentProject[]> {
		const roots: Map<string, IRecentProject> = new Map();
		for await (const log of this.#listLogs()) {
			const workspace: ISessionWorkspace | undefined = savedWorkspace(log);
			const summary: ISessionSummary | undefined = summarize(log);
			if (workspace === undefined || summary === undefined) {
				continue;
			}

			const { executionRoot, gitRoot }: ISessionWorkspace = workspace;
			const previous: IRecentProject | undefined = roots.get(executionRoot);
			if (previous === undefined || previous.updatedAt < summary.updatedAt) {
				roots.set(executionRoot, { executionRoot, gitRoot, updatedAt: summary.updatedAt });
			}
		}

		/**
		 * 按最近使用时间显示项目，时间相同时按路径排序
		 * @param left 左侧项目
		 * @param right 右侧项目
		 */
		function compareProjects(left: IRecentProject, right: IRecentProject): number {
			return left.updatedAt === right.updatedAt ? left.executionRoot.localeCompare(right.executionRoot)
				: right.updatedAt.localeCompare(left.updatedAt);
		}

		return [...roots.values()].sort(compareProjects);
	}

	/** 遍历当前目录可恢复的会话日志快照 */
	async * #listLogs(): AsyncGenerator<IParsedLog> {
		let entries: Dirent[];
		try {
			entries = await readdir(this.#directory, { withFileTypes: true });
		} catch (error) {
			if (hasCode(error, "ENOENT")) {
				return;
			}

			throw error;
		}

		for (const entry of entries) {
			if (!entry.isDirectory() || !uuidPattern.test(entry.name)) {
				continue;
			}

			const log: IParsedLog | undefined = await readLog(join(this.#directory, entry.name), entry.name);
			if (log !== undefined) {
				yield log;
			}
		}
	}
}
