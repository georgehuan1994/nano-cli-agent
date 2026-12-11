import { join } from "node:path";

import {
	initializeUserSettings, invalidSettingsField, type ISettingsFile, modelSettings, providerSettings,
	readSettingsFile, readUserSettings, resolveSettingsCredential, settingsLabel, settingsObject, type TCredentialState,
	type TModelSettings, type TProviderSettings, type TSettingsCredential, type TUserSettings, type TWorkspaceSettings,
	updateUserSettings, userSettingsPath, workspaceSettings,
} from "../settings.js";
import type { IOpenAIConfig, TModelApiType, TModelProvider, TReasoningEffort } from "../types.js";
import { normalizeOpenAIEndpoint } from "./config.js";
import { type ISessionWorkspace, readSessionWorkspace } from "./sessions/workspace.js";

export type TModelSource = "session" | "argument" | "environment" | "project" | "user" | "fixed";

export interface IModelSelection {
	/** 用户用来选择模型的稳定 profile 名 */
	readonly name?: string | undefined;
	/** 首个具有配置的选择来源 */
	readonly source: TModelSource;
	/** 来源对应的文件位置 */
	readonly sourcePath?: string | undefined;
	/** 模型的显示名称 */
	readonly label?: string | undefined;
	/** 网关提供商的显示名称 */
	readonly provider?: string | undefined;
	/** 模型和协议结构可用于会话选择，凭据可稍后填写 */
	readonly selectable?: boolean | undefined;
	/** 请求所需的凭据状态，不包含密钥或引用值 */
	readonly credentialState?: TCredentialState | undefined;
	/** 请求使用的模型 ID，缺少密钥时仍可展示 */
	readonly modelName?: string | undefined;
	/** 已选择的有效推理档位 */
	readonly reasoningEffort?: TReasoningEffort | undefined;
	/** 界面可供选择的档位 */
	readonly reasoningEfforts?: readonly TReasoningEffort[] | undefined;
	/** 该模型的网关支持搜索，忽略用户开关 */
	readonly searchSupported?: boolean | undefined;
	/** 仅供本轮模型请求使用的配置 */
	readonly config?: IOpenAIConfig | undefined;
	/** 无法继续时可直接展示的诊断 */
	readonly error?: string | undefined;
}

export interface IEditableProviderDraft {
	/** 界面使用的提供商显示名 */
	readonly name: string;
	/** 决定官方网关的协议和搜索能力 */
	readonly type: TModelProvider;
	/** 网关接受的请求协议 */
	readonly apiType: TModelApiType;
	/** 由旗下模型共用的网关地址 */
	readonly baseURL: string;
}

export interface IEditableModelDraft {
	/** 网关识别的模型 ID，可以与 profile 名不同 */
	readonly id: string;
	/** 界面显示的模型名 */
	readonly name: string;
	/** 输入和输出使用的总 token 数量 */
	readonly contextWindow?: number | undefined;
	/** 单次请求的最大输出 token 数量 */
	readonly maxOutputTokens?: number | undefined;
	/** 模型支持函数式工具调用 */
	readonly toolCalling: boolean;
	/** 模型允许用户选择的推理档位 */
	readonly reasoningEfforts?: readonly TReasoningEffort[] | undefined;
	/** 用户默认使用的推理档位 */
	readonly reasoningEffort?: TReasoningEffort | undefined;
	/** 网关允许该模型调用原生网页搜索 */
	readonly webSearch?: boolean | undefined;
	/** 兼容网关的该模型需要 DeepSeek Chat 推理回传 */
	readonly deepseekChat?: boolean | undefined;
}

export interface IEditableModel extends IEditableModelDraft {
	/** 模型在用户设置和会话中的稳定标识 */
	readonly profile: string;
}

export interface IEditableProvider extends IEditableProviderDraft {
	/** 设置中的稳定提供商标识 */
	readonly id: string;
	/** 该提供商下模型共用密钥的状态 */
	readonly credentialState: TCredentialState;
	/** 文件里已有非空配置，保存时可以保留 */
	readonly hasApiKey: boolean;
	/** 可以在该提供商下编辑的模型 */
	readonly models: readonly IEditableModel[];
}

interface ISaveProviderOptions {
	/** 新增时阻止覆盖同名提供商 */
	readonly create?: boolean | undefined;
	/** 省略时保留提供商密钥，空字符串显式清除 */
	readonly apiKey?: string | undefined;
}

interface ISaveModelOptions {
	/** 新增时阻止覆盖同名模型 */
	readonly create?: boolean | undefined;
}

interface IModelRecord {
	/** 用户用于选择该模型的稳定 profile 名 */
	readonly name: string;
	/** 配置中的提供商标识 */
	readonly providerId: string;
	/** 对应提供商的待校验配置 */
	readonly provider: unknown;
	/** 对应模型的待校验配置 */
	readonly model: unknown;
}

const deepseekEfforts: readonly TReasoningEffort[] = ["none", "low", "high", "max"];

/**
 * 枚举具有模型列表的提供商，随后对选中的记录独立校验
 * @param settings 已通过顶层校验的用户设置
 */
function modelRecords(settings: TUserSettings | undefined): IModelRecord[] {
	const records: IModelRecord[] = [];
	for (const [providerId, provider] of Object.entries(settings?.providers ?? {})) {
		const models: unknown = settingsObject(provider)?.["models"];
		for (const [name, model] of Object.entries(settingsObject(models) ?? {})) {
			records.push({ name, providerId, provider, model });
		}
	}

	return records;
}

/**
 * 确定指定模型能否使用该网关的网页搜索
 * @param provider 网关协议与类型
 * @param model 模型声明的搜索支持状态
 */
function supportsSearch(provider: TProviderSettings, model: TModelSettings): boolean {
	if (provider.type === "openai-compatible") {
		return provider.apiType === "responses" && model.webSearch === true;
	}

	return model.webSearch !== false;
}

/**
 * 校验网关协议并返回 SDK 构建所需的基地址
 * @param provider 已通过结构校验的提供商
 */
function resolveEndpoint(provider: IEditableProviderDraft): string {
	if (provider.type === "openai" && provider.apiType !== "responses") {
		throw new Error("OpenAI 官方网关的 apiType 必须为 responses。");
	}

	if (provider.type === "deepseek" && provider.apiType !== "chat-completions") {
		throw new Error("DeepSeek 网关的 apiType 必须为 chat-completions。");
	}

	return normalizeOpenAIEndpoint(provider.baseURL, "baseURL");
}

/**
 * 按协议和模型能力核对推理与上下文设置
 * @param provider 已通过结构校验的提供商
 * @param model 包含模型能力和 token 上限
 */
function checkModelOptions(provider: IEditableProviderDraft, model: TModelSettings): void {
	if (model.deepseekChat === true && provider.apiType !== "chat-completions") {
		throw new Error("deepseekChat 需要使用 chat-completions。");
	}

	if (model.contextWindow !== undefined && model.maxOutputTokens !== undefined
		&& model.maxOutputTokens >= model.contextWindow) {
		throw new Error("maxOutputTokens 必须小于 contextWindow。");
	}

	const levels: readonly TReasoningEffort[] = model.reasoningEfforts ?? [];
	if (provider.type === "deepseek") {
		for (const level of levels) {
			if (!deepseekEfforts.includes(level)) {
				throw new Error("DeepSeek 的 reasoningEfforts 只能包含 none、low、high 或 max。");
			}
		}
	}

	if (model.reasoningEffort !== undefined && !levels.includes(model.reasoningEffort)) {
		throw new Error("reasoningEffort 必须是模型支持的档位。");
	}
}

/**
 * 生成不含密钥的运行参数，模型选择和请求准备共用同一套校验
 * @param provider 包含协议和端点
 * @param model 包含模型能力和 token 上限
 * @param requested 本会话指定的推理档位
 * @param webSearch 用户允许且该模型支持网页搜索
 */
function resolveModel(
	provider: TProviderSettings, model: TModelSettings, requested: TReasoningEffort | undefined, webSearch: boolean,
): Omit<IOpenAIConfig, "apiKey"> {
	const baseURL: string = resolveEndpoint(provider);
	checkModelOptions(provider, model);
	if (!model.toolCalling) {
		throw new Error("模型需要支持工具调用。");
	}

	const levels: readonly TReasoningEffort[] = model.reasoningEfforts ?? [];
	const reasoningEffort: TReasoningEffort | undefined = requested ?? model.reasoningEffort ?? levels[0];
	if (reasoningEffort !== undefined && !levels.includes(reasoningEffort)) {
		throw new Error("reasoningEffort 必须是模型支持的档位。");
	}

	return {
		provider: provider.type, apiType: provider.apiType, modelName: model.id, webSearch, baseURL,
		...(model.deepseekChat === undefined ? {} : { deepseekChat: model.deepseekChat }),
		...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
		...(model.maxOutputTokens === undefined ? {} : { maxOutputTokens: model.maxOutputTokens }),
		...(reasoningEffort === undefined ? {} : { reasoningEffort }),
	};
}

/** 固定工作区可见的模型与设置来源，并承载面板的读写操作 */
export class ModelProfiles {
	#user: ISettingsFile<TUserSettings>;
	#project: ISettingsFile<TWorkspaceSettings>;
	readonly #startProfile: string | undefined;
	readonly #env: NodeJS.ProcessEnv;
	#records: readonly IModelRecord[];

	/**
	 * 接收已加载的用户和工作区设置
	 * @param user 用户级配置
	 * @param project 项目级配置
	 * @param startProfile CLI 参数指定的 profile
	 * @param env 当前启动环境
	 */
	public constructor(
		user: ISettingsFile<TUserSettings>, project: ISettingsFile<TWorkspaceSettings>,
		startProfile: string | undefined, env: NodeJS.ProcessEnv,
	) {
		this.#user = user;
		this.#project = project;
		this.#startProfile = startProfile;
		this.#env = env;
		this.#records = modelRecords(user.data);
	}

	/** 用户级文件的实际加载路径 */
	public get userPath(): string {
		return this.#user.path;
	}

	/** 当前项目默认配置文件的加载路径 */
	public get projectPath(): string {
		return this.#project.path;
	}

	/** 网页搜索设置未保存时按开启处理 */
	public get webSearchEnabled(): boolean {
		return this.#user.data?.webSearch !== false;
	}

	/** 解析追踪密钥，空设置和未定义的引用保留为可显示的状态 */
	public laminarCredential(): TSettingsCredential {
		return resolveSettingsCredential(this.#user.data?.laminar?.apiKey, this.#env);
	}

	/** 返回可供设置界面编辑的目录，只包含凭据配置状态 */
	public providerEntries(): readonly IEditableProvider[] {
		const providers: IEditableProvider[] = [];
		for (const [id, raw] of Object.entries(this.#user.data?.providers ?? {})) {
			const parsed: ReturnType<typeof providerSettings.safeParse> = providerSettings.safeParse(raw);
			if (!parsed.success) {
				continue;
			}

			const { models, apiKey, ...provider }: TProviderSettings = parsed.data;
			const editable: IEditableModel[] = [];
			for (const [profile, record] of Object.entries(models)) {
				const model: ReturnType<typeof modelSettings.safeParse> = modelSettings.safeParse(record);
				if (model.success) {
					editable.push({ ...model.data, profile });
				}
			}

			const credential: TSettingsCredential = resolveSettingsCredential(apiKey, this.#env);
			const address: URL | undefined = URL.parse(provider.baseURL) ?? undefined;
			// 地址中的用户信息或查询参数可能含密钥，仅在安全时返回原始地址供编辑
			const baseURL: string = address?.username === "" && address.password === ""
				&& address.search === "" && address.hash === "" ? provider.baseURL : "";
			providers.push({ ...provider, baseURL, id, models: editable, credentialState: credential.state,
				hasApiKey: (apiKey?.trim() ?? "") !== "" });
		}

		return providers;
	}

	/** 提供键盘选择器使用的稳定 profile 名称 */
	public list(): readonly string[] {
		const names: Set<string> = new Set();
		for (const record of this.#records) {
			names.add(record.name);
		}

		return [...names].sort();
	}

	/**
	 * 校验一个指定的模型及其本会话推理档位
	 * @param name 用户或模型选择器指定的 profile
	 * @param effort 本会话指定的档位，省略时使用模型默认值
	 */
	public select(name: string, effort?: TReasoningEffort): IModelSelection {
		return this.#resolveNamed({ source: "session", name }, name, effort, this.#user, this.#records);
	}

	/**
	 * 按会话、启动参数、环境、项目、用户顺序解析模型
	 * @param sessionProfile 会话记录中显式选择的 profile
	 * @param sessionEffort 与会话选中模型匹配的档位
	 */
	public resolve(sessionProfile?: string, sessionEffort?: TReasoningEffort): IModelSelection {
		const environment: string | undefined = this.#env["NCA_PROFILE"]?.trim();
		const candidates: readonly IModelSelection[] = [
			{ source: "session", name: sessionProfile },
			{ source: "argument", name: this.#startProfile },
			{ source: "environment", name: environment === "" ? undefined : environment },
			{ source: "project", name: this.#project.data?.defaultProfile, sourcePath: this.projectPath,
				error: this.#project.error },
			{ source: "user", name: this.#user.data?.defaultProfile, sourcePath: this.userPath, error: this.#user.error },
		];
		for (const candidate of candidates) {
			if (candidate.error !== undefined) {
				return candidate;
			}

			if (candidate.name !== undefined) {
				const effort: TReasoningEffort | undefined = candidate.source === "session" ? sessionEffort : undefined;
				return this.#resolveNamed(candidate, candidate.name, effort, this.#user, this.#records);
			}
		}

		return { source: "user", sourcePath: this.userPath, error: this.#missingDefault() };
	}

	/** 用随程序附带的示例初始化缺少的模型目录 */
	public async createExample(): Promise<void> {
		await initializeUserSettings(this.userPath);
		await this.#refresh();
	}

	/** 重新加载当前工作区和用户文件，诊断后更新界面可见配置 */
	public async reload(): Promise<void> {
		await this.#refresh();
		const error: string | undefined = this.#user.error ?? this.#project.error
			?? (this.#user.data === undefined ? this.#missingDefault() : undefined);
		if (error !== undefined) {
			throw new Error(error);
		}
	}

	/**
	 * 修改用户默认模型与模型默认推理档位
	 * @param name 用户确认设为默认的 profile
	 * @param effort 选中的档位
	 */
	public async saveDefault(name: string, effort?: TReasoningEffort): Promise<void> {
		const path: string = this.userPath;
		/**
		 * 重新加载后校验将保存的选择，避免覆盖其他终端已保存的字段
		 * @param settings 写入锁内重新读取的用户设置
		 */
		const saveProfile: (settings: TUserSettings) => void = (settings: TUserSettings): void => {
			const records: readonly IModelRecord[] = modelRecords(settings);
			const selection: IModelSelection = this.#resolveNamed(
				{ source: "user", name }, name, effort, { path, data: settings }, records,
			);
			if (selection.selectable !== true) {
				throw new Error(selection.error ?? "当前模型无法设为用户默认。");
			}

			/**
			 * 找到用户刚才选择的模型对应的原始配置
			 * @param candidate 一条模型记录
			 */
			function matchesName(candidate: IModelRecord): boolean {
				return candidate.name === name;
			}

			const record: IModelRecord | undefined = records.find(matchesName);
			const model: Record<string, unknown> | undefined = settingsObject(record?.model);
			if (model !== undefined && effort !== undefined) {
				model["reasoningEffort"] = effort;
			}

			settings.defaultProfile = name;
		};

		await updateUserSettings(path, saveProfile);
		await this.#refresh();
	}

	/**
	 * 新增或更新提供商的网关设置，保留下属模型和凭据
	 * @param id 已有或新建提供商的稳定标识
	 * @param draft 用户确认的网关和协议
	 * @param options 区分新增和编辑，并携带明确修改的密钥
	 */
	public async saveProvider(id: string, draft: IEditableProviderDraft, options?: ISaveProviderOptions): Promise<void> {
		const providerId: string = settingsLabel.parse(id);
		const apiKey: string | undefined = options?.apiKey?.trim();
		if (apiKey !== undefined) {
			const edited: TSettingsCredential = resolveSettingsCredential(apiKey, this.#env);
			if (edited.state === "invalid") {
				throw new Error(edited.message);
			}
		}

		/**
		 * 按最新目录校验重复键和协议变化
		 * @param settings 在文件写入锁内读取的最新值
		 */
		function save(settings: TUserSettings): void {
			const providers: Record<string, unknown> = settings.providers ?? {};
			const previous: unknown = Object.hasOwn(providers, providerId) ? providers[providerId] : undefined;
			if (options?.create === true ? previous !== undefined : previous === undefined) {
				throw new Error(options?.create === true ? "该提供商标识已存在。" : "该提供商已不存在，请重新载入设置。");
			}

			const stored: Record<string, unknown> | undefined = settingsObject(previous);
			const models: unknown = stored?.["models"] ?? {};
			const provider: TProviderSettings = providerSettings.parse({
				...draft, models, apiKey: apiKey ?? stored?.["apiKey"] ?? "",
			});
			resolveEndpoint(provider);
			for (const record of Object.values(provider.models)) {
				checkModelOptions(provider, modelSettings.parse(record));
			}

			settings.providers = { ...providers, [providerId]: provider };
		}

		await updateUserSettings(this.userPath, save);
		await this.#refresh();
	}

	/**
	 * 新增或编辑一个模型，沿用提供商的凭据配置
	 * @param providerId 关联的网关标识
	 * @param profile 会话使用的持久化模型名
	 * @param draft 模型的最新参数
	 * @param options 区分新增和编辑
	 */
	public async saveModel(
		providerId: string, profile: string, draft: IEditableModelDraft, options?: ISaveModelOptions,
	): Promise<void> {
		const name: string = settingsLabel.parse(profile);
		/**
		 * 在最新目录查找旧记录并仅更新模型参数
		 * @param settings 在文件写入锁内读取的最新值
		 */
		function save(settings: TUserSettings): void {
			const providers: Record<string, unknown> | undefined = settings.providers;
			if (providers === undefined || !Object.hasOwn(providers, providerId)) {
				throw new Error("该提供商已不存在，请重新载入设置。");
			}

			const provider: TProviderSettings = providerSettings.parse(providers[providerId]);
			const previous: unknown = Object.hasOwn(provider.models, name) ? provider.models[name] : undefined;
			if (options?.create === true) {
				for (const record of modelRecords(settings)) {
					if (record.name === name) {
						throw new Error("该 profile 标识已存在。");
					}
				}
			} else if (previous === undefined) {
				throw new Error("该模型已不存在，请重新载入设置。");
			}

			const model: TModelSettings = modelSettings.parse(draft);
			checkModelOptions(provider, model);
			providers[providerId] = { ...provider, models: { ...provider.models, [name]: model } };
		}

		await updateUserSettings(this.userPath, save);
		await this.#refresh();
	}

	/**
	 * 在用户级设置网页搜索开关
	 * @param enabled 后续轮次允许模型调用网页搜索
	 */
	public async setWebSearch(enabled: boolean): Promise<void> {
		/**
		 * 更新开关并保留模型和其他偏好
		 * @param settings 写入锁内重新读取的用户设置
		 */
		function save(settings: TUserSettings): void {
			settings.webSearch = enabled;
		}

		await updateUserSettings(this.userPath, save);
		await this.#refresh();
	}

	/** 一次替换解析使用的文件快照和菜单模型列表 */
	async #refresh(): Promise<void> {
		const documents: [ISettingsFile<TUserSettings>, ISettingsFile<TWorkspaceSettings>] = await Promise.all([
			readUserSettings(this.userPath), readSettingsFile(this.projectPath, workspaceSettings),
		]);
		[this.#user, this.#project] = documents;
		this.#records = modelRecords(this.#user.data);
	}

	/** 确定当前需要创建文件还是在已有文件中选择默认模型 */
	#missingDefault(): string {
		return this.#user.data === undefined ? `请创建用户配置 ${this.userPath}，并设置默认模型。`
			: `请在配置文件 ${this.userPath} 中设置 defaultProfile，或使用 /model 选模型。`;
	}

	/**
	 * 校验一条命名配置，保留即使缺凭据也能展示的模型信息
	 * @param selection 已确定的选择来源
	 * @param name 所选模型的稳定 profile 名
	 * @param effort 可覆盖模型默认值的档位
	 * @param user 本次使用的用户设置快照
	 * @param records 与用户快照对应的模型目录
	 */
	#resolveNamed(
		selection: IModelSelection, name: string, effort: TReasoningEffort | undefined,
		user: ISettingsFile<TUserSettings>, records: readonly IModelRecord[],
	): IModelSelection {
		if (user.error !== undefined) {
			return { ...selection, error: user.error };
		}

		/**
		 * 过滤本次选择的 profile
		 * @param record 用户声明的一条模型记录
		 */
		function isNamed(record: IModelRecord): boolean {
			return record.name === name;
		}

		const matches: readonly IModelRecord[] = records.filter(isNamed);
		const record: IModelRecord | undefined = matches[0];
		if (record === undefined) {
			return { ...selection, error: `配置文件 ${user.path} 中没有 profile ${JSON.stringify(name)}。` };
		}

		if (matches.length > 1) {
			return { ...selection, error: `配置文件 ${user.path} 中的 profile ${JSON.stringify(name)} 重复。` };
		}

		const provider: ReturnType<typeof providerSettings.safeParse> = providerSettings.safeParse(record.provider);
		const model: ReturnType<typeof modelSettings.safeParse> = modelSettings.safeParse(record.model);
		const location: string = `${user.path} 中的 providers.${record.providerId}`;
		if (!provider.success) {
			return { ...selection, error: `${location} 的${invalidSettingsField(provider.error)}无效。` };
		}

		if (!model.success) {
			return { ...selection, provider: provider.data.name,
				error: `${location}.models.${name} 的${invalidSettingsField(model.error)}无效。` };
		}

		const searchSupported: boolean = supportsSearch(provider.data, model.data);
		const details: IModelSelection = {
			...selection, label: model.data.name, provider: provider.data.name,
			modelName: model.data.id, reasoningEfforts: model.data.reasoningEfforts, searchSupported,
		};
		try {
			const config: Omit<IOpenAIConfig, "apiKey"> = resolveModel(
				provider.data, model.data, effort, user.data?.webSearch !== false && searchSupported,
			);
			const credential: TSettingsCredential = resolveSettingsCredential(provider.data.apiKey, this.#env);
			const available: IModelSelection = { ...details, selectable: true,
				reasoningEffort: config.reasoningEffort, credentialState: credential.state };
			return credential.state === "ready" ? { ...available, config: { ...config, apiKey: credential.apiKey } } :
					{ ...available, error: `${location} · ${credential.message}` };
		} catch (error) {
			const message: string = error instanceof Error ? error.message : "模型字段无效。";
			return { ...details, error: `${location}.models.${name} · ${message}` };
		}
	}
}

/**
 * 加载每个工作区的设置和用户模型目录，先登记凭据再查 Git
 * @param workspace 执行根或已查询的工作区元数据
 * @param startProfile CLI 参数指定的 profile
 * @param env 提供模型选择和凭据变量的环境
 * @param userPath 可覆盖用户文件位置以隔离测试
 */
export async function readModelProfiles(
	workspace: ISessionWorkspace | string, startProfile?: string, env: NodeJS.ProcessEnv = process.env,
	userPath: string = userSettingsPath(env),
): Promise<ModelProfiles> {
	const user: ISettingsFile<TUserSettings> = await readUserSettings(userPath);
	const metadata: ISessionWorkspace = typeof workspace === "string"
		? await readSessionWorkspace(workspace) : workspace;
	const project: ISettingsFile<TWorkspaceSettings> = await readSettingsFile(
		join(metadata.gitRoot ?? metadata.executionRoot, ".nca", "settings.json"), workspaceSettings,
	);
	return new ModelProfiles(user, project, startProfile, env);
}
