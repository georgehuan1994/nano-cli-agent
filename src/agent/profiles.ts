import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

import { z } from "zod";

import type { IOpenAIConfig, TReasoningEffort } from "../types.js";
import { normalizeOpenAIEndpoint, parseReasoningEffort, readOpenAIConfig, readSearchApiKey } from "./config.js";
import { registerModelCredentialVariable } from "./localEnvironment.js";
import { type ISessionWorkspace, readSessionWorkspace } from "./sessions/workspace.js";

const profileName: z.ZodString = z.string().trim().min(1).regex(/^[^\p{Cc}]+$/u);
const credentialVariable: z.ZodString = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/u);
const credentialFields = { apiKeyEnv: credentialVariable } satisfies z.ZodRawShape;
const credentialReference: z.ZodObject<typeof credentialFields> = z.object(credentialFields);
const profileFields = {
	baseURL: z.string().trim().min(1),
	modelName: z.string().trim().min(1),
	apiKeyEnv: credentialVariable,
	reasoningEffort: z.string().optional(),
	contextWindow: z.int().positive().optional(),
	capabilities: z.strictObject({ toolCalling: z.boolean(), reasoningEffort: z.boolean().optional() }),
} satisfies z.ZodRawShape;
const profileDefinition: z.ZodObject<typeof profileFields, z.core.$strict> = z.strictObject(profileFields);
const projectFields = { defaultProfile: profileName.optional() } satisfies z.ZodRawShape;
const userFields = {
	...projectFields,
	profiles: z.record(profileName, z.unknown()).optional(),
} satisfies z.ZodRawShape;
const userConfiguration: z.ZodObject<typeof userFields, z.core.$strict> = z.strictObject(userFields);
const projectConfiguration: z.ZodObject<typeof projectFields, z.core.$strict> = z.strictObject(projectFields);

type TUserConfiguration = z.infer<typeof userConfiguration>;
type TProjectConfiguration = z.infer<typeof projectConfiguration>;

interface IConfigurationFile<TValue> {
	/** 用于定位和展示配置来源的绝对路径 */
	readonly path: string;
	/** 通过校验的配置，文件不存在时省略 */
	readonly data?: TValue;
	/** 读取或解析失败时的诊断，不包含原始配置内容 */
	readonly error?: string;
}

export type TModelSource = "session" | "argument" | "environment" | "project" | "user" | "dotenv";

export interface IModelSelection {
	/** 被选中的命名 profile，传统 dotenv 模式下省略 */
	readonly name?: string | undefined;
	/** 首个具有配置的选择来源 */
	readonly source: TModelSource;
	/** 来源对应的配置文件路径，启动参数等来源省略 */
	readonly sourcePath?: string | undefined;
	/** 运行时允许读取的凭据变量名，适合在设置面板显示 */
	readonly apiKeyEnv?: string | undefined;
	/** 交给本轮模型的配置，凭据值仅在运行时使用 */
	readonly config?: IOpenAIConfig | undefined;
	/** 选择存在但无效时的诊断 */
	readonly error?: string | undefined;
}

/**
 * 获取平台上的用户级模型配置文件位置
 * @param env 与当前启动配置一致的环境变量
 */
export function userModelProfilesPath(env: NodeJS.ProcessEnv): string {
	if (process.platform === "win32") {
		return join(homedir(), ".nano-cli-agent", "config.json");
	}

	const configured: string | undefined = env["XDG_CONFIG_HOME"];
	const directory: string = configured !== undefined && isAbsolute(configured)
		? configured : join(homedir(), ".config");
	return join(directory, "nano-cli-agent", "config.json");
}

/**
 * 读取 JSON 配置，区分文件尚未创建和已有配置损坏
 * @param path 本次读取的配置路径
 * @param schema 对应用户或项目配置的结构约束
 */
async function readConfiguration<TValue>(
	path: string, schema: z.ZodType<TValue>,
): Promise<IConfigurationFile<TValue>> {
	let content: string;
	try {
		content = await readFile(path, "utf8");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") {
			return { path };
		}

		return { path, error: `无法读取配置文件 ${path}。` };
	}

	try {
		const raw: unknown = JSON.parse(content);
		const parsed: z.ZodSafeParseResult<TValue> = schema.safeParse(raw);
		return parsed.success ? { path, data: parsed.data } : { path, error: `配置文件 ${path} 的字段无效。` };
	} catch {
		return { path, error: `配置文件 ${path} 不是有效的 JSON。` };
	}
}

/**
 * 根据来源选择首个 profile 并按本次进程环境核验配置
 * @param name 已选中的命名 profile
 * @param raw 用户配置中的 profile 字段
 * @param env 启动时已加载 dotenv 的环境
 */
function resolveNamedProfile(name: string, raw: unknown, env: NodeJS.ProcessEnv): IOpenAIConfig {
	const parsed: ReturnType<typeof profileDefinition.safeParse> = profileDefinition.safeParse(raw);
	if (!parsed.success) {
		const field: string = parsed.error.issues[0]?.path.join(".") ?? "";
		const subject: string = field === "" ? "字段" : `字段 ${field}`;
		throw new Error(`profile ${JSON.stringify(name)} 的${subject}无效。`);
	}

	const {
		apiKeyEnv, baseURL, contextWindow, modelName, reasoningEffort, capabilities,
	}: typeof parsed.data = parsed.data;
	if (!capabilities.toolCalling) {
		throw new Error(`profile ${JSON.stringify(name)} 需要支持工具调用。`);
	}

	const endpoint: string = normalizeOpenAIEndpoint(baseURL, "baseURL");
	const effort: TReasoningEffort = parseReasoningEffort(reasoningEffort, "reasoningEffort");
	const apiKey: string = env[apiKeyEnv]?.trim() ?? "";
	if (apiKey === "" || /^\$\{input:[^}]+\}$/u.test(apiKey)) {
		throw new Error(`请在环境变量 ${apiKeyEnv} 中配置 profile ${JSON.stringify(name)} 的网关凭据。`);
	}

	return {
		baseURL: endpoint, apiKey, modelName, contextWindow, searchApiKey: readSearchApiKey(env),
		reasoningEffort: capabilities.reasoningEffort === false ? undefined : effort,
	};
}

export class ModelProfiles {
	readonly #user: IConfigurationFile<TUserConfiguration>;
	readonly #project: IConfigurationFile<TProjectConfiguration>;
	readonly #startProfile: string | undefined;
	readonly #env: NodeJS.ProcessEnv;

	/**
	 * 固定工作区可见的配置来源和启动选择
	 * @param user 已读取的用户配置文件
	 * @param project 已读取的项目配置文件
	 * @param startProfile CLI 参数指定的 profile
	 * @param env 启动时加载的环境变量
	 */
	public constructor(
		user: IConfigurationFile<TUserConfiguration>, project: IConfigurationFile<TProjectConfiguration>,
		startProfile: string | undefined, env: NodeJS.ProcessEnv,
	) {
		this.#user = user;
		this.#project = project;
		this.#startProfile = startProfile;
		this.#env = env;
	}

	/** 展示网页搜索是否已配置，独立于模型选择是否有效 */
	public get hasSearch(): boolean {
		return readSearchApiKey(this.#env) !== undefined;
	}

	/** 获取键盘选择器可展示的命名 profile */
	public list(): readonly string[] {
		return Object.keys(this.#user.data?.profiles ?? {}).sort();
	}

	/**
	 * 显式选择会话接下来的模型 profile
	 * @param name 键盘选择或手工输入的 profile 名称
	 */
	public select(name: string): IModelSelection {
		return this.resolve(name);
	}

	/**
	 * 按会话、参数、环境、项目、用户和 dotenv 的顺序解析模型
	 * @param sessionProfile 会话日志或当前会话显式选择的 profile
	 */
	public resolve(sessionProfile?: string): IModelSelection {
		const environment: string | undefined = this.#env["NCA_PROFILE"]?.trim();
		const candidates: readonly IModelSelection[] = [
			{ source: "session", name: sessionProfile },
			{ source: "argument", name: this.#startProfile },
			{ source: "environment", name: environment === "" ? undefined : environment },
			{ source: "project", name: this.#project.data?.defaultProfile, sourcePath: this.#project.path,
				error: this.#project.error },
			{ source: "user", name: this.#user.data?.defaultProfile, sourcePath: this.#user.path, error: this.#user.error },
		];
		for (const candidate of candidates) {
			if (candidate.error !== undefined) {
				return candidate;
			}

			if (candidate.name !== undefined) {
				return this.#resolveNamed(candidate, candidate.name);
			}
		}

		const selected: IModelSelection = {
			source: "dotenv", sourcePath: this.#env["DOTENV_CONFIG_PATH"] ?? ".env", apiKeyEnv: "OPENAI_API_KEY",
		};
		try {
			return { ...selected, config: readOpenAIConfig(this.#env) };
		} catch (error) {
			return { ...selected, error: error instanceof Error ? error.message : "无法读取 dotenv 网关配置。" };
		}
	}

	/**
	 * 核验选中的 profile，保留来源供设置面板展示
	 * @param selection 选中名称及其来源
	 * @param name 用户配置中对应的 profile 名称
	 */
	#resolveNamed(selection: IModelSelection, name: string): IModelSelection {
		if (this.#user.error !== undefined) {
			return { ...selection, error: this.#user.error };
		}

		const profiles: TUserConfiguration["profiles"] = this.#user.data?.profiles;
		if (profiles === undefined || !Object.hasOwn(profiles, name)) {
			return { ...selection, error: `用户配置中没有 profile ${JSON.stringify(name)}。` };
		}

		const raw: unknown = profiles[name];
		const reference: ReturnType<typeof credentialReference.safeParse> = credentialReference.safeParse(raw);
		const details: IModelSelection = {
			...selection, apiKeyEnv: reference.success ? reference.data.apiKeyEnv : undefined,
		};
		try {
			return { ...details, config: resolveNamedProfile(name, raw, this.#env) };
		} catch (error) {
			return { ...details, error: error instanceof Error ? error.message : "无法读取选中的 profile。" };
		}
	}
}

/**
 * 加载用户 profile 和工作区默认配置，先登记凭据再查询 Git 根目录
 * @param workspace 执行根或已经解析的工作区信息
 * @param startProfile CLI 参数指定的 profile
 * @param env 含 dotenv 值的启动环境
 * @param userPath 用户配置路径，默认按平台确定
 */
export async function readModelProfiles(
	workspace: ISessionWorkspace | string, startProfile?: string, env: NodeJS.ProcessEnv = process.env,
	userPath: string = userModelProfilesPath(env),
): Promise<ModelProfiles> {
	const user: IConfigurationFile<TUserConfiguration> = await readConfiguration(userPath, userConfiguration);
	// 无效 profile 的凭据也不应被 Git、编辑器或诊断子进程继承
	for (const raw of Object.values(user.data?.profiles ?? {})) {
		const reference: ReturnType<typeof credentialReference.safeParse> = credentialReference.safeParse(raw);
		if (reference.success) {
			registerModelCredentialVariable(reference.data.apiKeyEnv);
		}
	}

	const metadata: ISessionWorkspace = typeof workspace === "string"
		? await readSessionWorkspace(workspace) : workspace;
	const project: IConfigurationFile<TProjectConfiguration> =
		await readConfiguration(join(metadata.gitRoot ?? metadata.executionRoot, ".nca.json"), projectConfiguration);
	return new ModelProfiles(user, project, startProfile, env);
}
