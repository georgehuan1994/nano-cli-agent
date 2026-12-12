import { randomUUID } from "node:crypto";
import { link, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import type { Server } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { z } from "zod";

import { registerModelCredentialVariable } from "./agent/localEnvironment.js";
import { acquireLocalWriteLock, releaseLocalWriteLock } from "./localWriteLock.js";
import type { TReasoningEffort } from "./types.js";

export const MAX_TERMINAL_WINDOW_DIMENSION: number = 32_767;
export const SETTINGS_SCHEMA_VERSION: number = 2;
export const SETTINGS_EXAMPLE_PATH: string = fileURLToPath(new URL("../.nca/settings.example.json", import.meta.url));
const reasoningEffortSchema: z.ZodEnum<{
	readonly [TEffort in TReasoningEffort]: TEffort;
}> = z.enum(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
export const settingsLabel: z.ZodString = z.string().trim().min(1).regex(/^[^\p{Cc}]+$/u);
const credentialReferencePattern: RegExp = /^\$\{(?<name>[A-Za-z_][A-Za-z0-9_]*)\}$/u;
const windowDimension: z.ZodNumber = z.int().min(1).max(MAX_TERMINAL_WINDOW_DIMENSION);
const windowFields = { columns: windowDimension, rows: windowDimension } satisfies z.ZodRawShape;
const terminalWindow: z.ZodObject<typeof windowFields, z.core.$strict> = z.strictObject(windowFields);

const apiKeySetting: z.ZodOptional<z.ZodString> = z.string().optional();
const laminarFields = { apiKey: apiKeySetting } satisfies z.ZodRawShape;
const laminarSettings: z.ZodObject<typeof laminarFields, z.core.$strict> = z.strictObject(laminarFields);

const modelFields = {
	id: settingsLabel,
	name: settingsLabel,
	contextWindow: z.int().positive().optional(),
	maxOutputTokens: z.int().positive().optional(),
	toolCalling: z.boolean(),
	reasoningEfforts: z.array(reasoningEffortSchema).min(1).optional(),
	reasoningEffort: reasoningEffortSchema.optional(),
	webSearch: z.boolean().optional(),
	deepseekChat: z.boolean().optional(),
} satisfies z.ZodRawShape;

export const modelSettings: z.ZodObject<typeof modelFields, z.core.$strict> = z.strictObject(modelFields);
const providerFields = {
	name: settingsLabel,
	type: z.enum(["openai", "deepseek", "openai-compatible"]),
	apiType: z.enum(["responses", "chat-completions"]),
	baseURL: settingsLabel,
	apiKey: apiKeySetting,
	models: z.record(settingsLabel, z.unknown()),
} satisfies z.ZodRawShape;

export const providerSettings: z.ZodObject<typeof providerFields, z.core.$strict> = z.strictObject(providerFields);
const workspaceFields = { defaultProfile: settingsLabel.optional() } satisfies z.ZodRawShape;
export const workspaceSettings: z.ZodObject<typeof workspaceFields, z.core.$strict> = z.strictObject(workspaceFields);
const userFields = {
	...workspaceFields,
	schemaVersion: z.literal(SETTINGS_SCHEMA_VERSION),
	providers: z.record(settingsLabel, z.unknown()).optional(),
	webSearch: z.boolean().optional(),
	window: terminalWindow.optional(),
	laminar: laminarSettings.optional(),
} satisfies z.ZodRawShape;

export const userSettings: z.ZodObject<typeof userFields, z.core.$strict> = z.strictObject(userFields);

export type TModelSettings = z.infer<typeof modelSettings>;
export type TProviderSettings = z.infer<typeof providerSettings>;
export type TUserSettings = z.infer<typeof userSettings>;
export type TWorkspaceSettings = z.infer<typeof workspaceSettings>;

export type TCredentialState = "ready" | "missing" | "invalid";

export type TSettingsCredential = {
	/** 可以构造网关请求 */
	readonly state: "ready";
	/** 解析后的密钥，只用于请求 */
	readonly apiKey: string;
} | {
	/** 可以编辑或选择模型，执行请求前需要补齐凭据 */
	readonly state: "missing" | "invalid";
	/** 可展示的诊断，只包含字段或引用的变量名 */
	readonly message: string;
};

export interface ISettingsFile<TData> {
	/** 跟随设置来源展示的绝对路径 */
	readonly path: string;
	/** 文件存在且通过校验时的配置 */
	readonly data?: TData;
	/** 读取失败时可直接展示的诊断 */
	readonly error?: string;
}

/**
 * 从解析后的 JSON 对象读取字段
 * @param value 可能为数组、标量或对象的 JSON 值
 */
export function settingsObject(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value && !Array.isArray(value)
		? value as Record<string, unknown> : undefined;
}

/**
 * 解析用户设置文件所在位置
 * @param env 提供 Linux XDG 路径的进程环境
 */
export function userSettingsPath(env: NodeJS.ProcessEnv = process.env): string {
	if (process.platform === "win32") {
		return join(homedir(), ".nano-cli-agent", "settings.json");
	}

	const configured: string | undefined = env["XDG_CONFIG_HOME"];
	const directory: string = configured !== undefined && isAbsolute(configured)
		? configured : join(homedir(), ".config");
	return join(directory, "nano-cli-agent", "settings.json");
}

/**
 * 将字段路径用于诊断，避免输出配置原文和密钥
 * @param error Zod 校验产生的结构化错误
 */
export function invalidSettingsField(error: z.ZodError): string {
	const field: string = error.issues[0]?.path.join(".") ?? "";
	return field === "" ? "字段" : `字段 ${field}`;
}

/**
 * 用同一套字段诊断校验运行时读取或安装时即将发布的设置
 * @param content 设置文件原文
 * @param path 诊断所用的设置路径
 * @param schema 读取方要求校验的字段
 * @param onRead 解析后、字段校验前调用的凭据登记函数
 */
export function parseSettingsText<TData>(
	content: string, path: string, schema: z.ZodType<TData>, onRead?: (value: unknown) => void,
): ISettingsFile<TData> {
	let raw: unknown;
	try {
		raw = JSON.parse(content.replace(/^\uFEFF/u, ""));
	} catch {
		return { path, error: `配置文件 ${path} 不是有效的 JSON。` };
	}

	onRead?.(raw);
	const parsed: z.ZodSafeParseResult<TData> = schema.safeParse(raw);
	return parsed.success ? { path, data: parsed.data } :
			{ path, error: `配置文件 ${path} 的${invalidSettingsField(parsed.error)}无效。` };
}

/**
 * 读取 JSON 设置，文件缺失时保留路径供初始化
 * @param path 要读取的设置文件位置
 * @param schema 对应设置文件的结构
 * @param onRead 校验前需要登记凭据变量名时使用
 */
export async function readSettingsFile<TData>(
	path: string, schema: z.ZodType<TData>, onRead?: (value: unknown) => void,
): Promise<ISettingsFile<TData>> {
	let content: string;
	try {
		content = await readFile(path, "utf8");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") {
			return { path };
		}

		return { path, error: `无法读取配置文件 ${path}。` };
	}

	return parseSettingsText(content, path, schema, onRead);
}

/**
 * 在查询 Git 或启动其他本地子进程前登记用到的凭据变量
 * @param value 用户文件中可能尚未通过校验的值
 */
function registerCredentials(value: unknown): void {
	const object: Record<string, unknown> | undefined = settingsObject(value);
	const providers: Record<string, unknown> | undefined = settingsObject(object?.["providers"]);
	/**
	 * 从尚未校验的配置提取密钥引用，不把原值附到错误里
	 * @param entry 网关或 Laminar 配置
	 */
	function register(entry: unknown): void {
		const key: unknown = settingsObject(entry)?.["apiKey"];
		const name: string | undefined = typeof key === "string"
			? credentialReferencePattern.exec(key.trim())?.groups?.["name"] : undefined;
		if (name !== undefined) {
			registerModelCredentialVariable(name);
		}
	}

	register(object?.["laminar"]);
	for (const provider of Object.values(providers ?? {})) {
		register(provider);
	}
}

/**
 * 读取用户文件并登记其环境变量凭据
 * @param path 用户级配置文件位置
 */
export function readUserSettings(path: string): Promise<ISettingsFile<TUserSettings>> {
	return readSettingsFile(path, userSettings, registerCredentials);
}

/**
 * 读取配置内联密钥或它引用的变量
 * @param apiKey 已通过结构校验的凭据字段，允许留空
 * @param env 提供引用变量的进程环境
 */
export function resolveSettingsCredential(apiKey: string | undefined, env: NodeJS.ProcessEnv): TSettingsCredential {
	const setting: string = apiKey?.trim() ?? "";
	const name: string | undefined = credentialReferencePattern.exec(setting)?.groups?.["name"];
	const candidate: unknown = name === undefined ? setting : env[name];
	const value: string = typeof candidate === "string" ? candidate.trim() : "";
	if (value === "") {
		return { state: "missing", message: name === undefined ? "请在 apiKey 中填写 API Key。"
			: `请设置 apiKey 引用的环境变量 ${name}。` };
	}

	if (!/^[!-~]+$/u.test(value) || value.includes("${")) {
		const reference: string = name === undefined ? "apiKey" : `环境变量 ${name}`;
		return { state: "invalid", message: `${reference} 中的 API Key 格式无效。` };
	}

	return { state: "ready", apiKey: value };
}

/**
 * 序列化同一个用户文件上的界面保存及安装初始化
 * @param path 用户级配置文件位置
 * @param write 取得锁后对实际文件执行的写入事务
 */
export async function withSettingsWriteLock(path: string, write: (target: string) => Promise<void>): Promise<void> {
	const directory: string = dirname(path);
	await mkdir(directory, { recursive: true, mode: 0o700 });
	const canonical: string = await realpath(directory);
	const target: string = join(canonical, basename(path));
	let lock: Server | undefined;
	for (let attempt: number = 0; attempt < 20 && lock === undefined; attempt++) {
		lock = await acquireLocalWriteLock("settings", canonical, basename(path).toLowerCase());
		if (lock === undefined) {
			await delay(50);
		}
	}

	if (lock === undefined) {
		throw new Error(`配置文件 ${path} 正在被另一个终端修改，请重试。`);
	}

	try {
		await write(target);
	} finally {
		await releaseLocalWriteLock(lock);
	}
}

/**
 * 通过临时文件发布完整设置，初次安装可要求目标不存在
 * @param target 已解析的用户设置路径
 * @param content 要落盘的完整 JSON 字节
 * @param createOnly 目标文件已存在时停止，避免覆盖刚创建的用户设置
 */
export async function writeSettingsAtomically(
	target: string, content: string | Uint8Array, createOnly: boolean = false,
): Promise<void> {
	const temporary: string = `${target}.${randomUUID()}.tmp`;
	try {
		await writeFile(temporary, content, { encoding: "utf8", flag: "wx", mode: 0o600, flush: true });
		if (createOnly) {
			await link(temporary, target);
		} else {
			await rename(temporary, target);
		}
	} finally {
		await rm(temporary, { force: true });
	}
}

/**
 * 在进程间独占写入期间读入现有设置，只保存本次需要变动的字段
 * @param path 用户级配置文件位置
 * @param update 对最新配置执行的同步更新
 */
export async function updateUserSettings(path: string, update: (settings: TUserSettings) => void): Promise<void> {
	/**
	 * 在写入前重新加载文件，避免覆盖另一个终端已提交的设置
	 * @param target 持有写入权的实际路径
	 */
	async function write(target: string): Promise<void> {
		const current: ISettingsFile<TUserSettings> = await readUserSettings(target);
		if (current.error !== undefined) {
			throw new Error(current.error);
		}

		const data: TUserSettings = current.data ?? { schemaVersion: SETTINGS_SCHEMA_VERSION };
		update(data);
		await writeSettingsAtomically(target, `${JSON.stringify(data, undefined, "\t")}\n`, current.data === undefined);
	}

	await withSettingsWriteLock(path, write);
}

/**
 * 用发行包附带的模板准备尚未创建的模型目录
 * @param path 用户文件位置
 */
export async function initializeUserSettings(path: string): Promise<void> {
	const template: ISettingsFile<TUserSettings> = await readSettingsFile(SETTINGS_EXAMPLE_PATH, userSettings);
	if (template.data === undefined) {
		throw new Error(template.error ?? "找不到随程序提供的 settings.example.json。");
	}

	const data: TUserSettings = template.data;
	/**
	 * 保留先前保存的窗口和搜索偏好，只补充模型目录
	 * @param settings 锁内重读的最新设置
	 */
	function createCatalog(settings: TUserSettings): void {
		if (settings.providers !== undefined) {
			throw new Error(`配置文件 ${path} 已包含提供商，请直接编辑文件。`);
		}

		settings.providers = data.providers;
		settings.defaultProfile ??= data.defaultProfile;
		settings.webSearch ??= data.webSearch;
	}

	await updateUserSettings(path, createCatalog);
}
