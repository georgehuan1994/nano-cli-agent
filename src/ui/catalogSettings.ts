import type {
	IEditableModel, IEditableModelDraft, IEditableProvider, IEditableProviderDraft, ModelProfiles,
} from "../agent/profiles.js";
import type { TModelApiType, TModelProvider, TReasoningEffort } from "../types.js";
import type { ITerminalChoice } from "./terminalChoice.js";
import type { ISettingsItem } from "./terminalSettings.js";

export interface ICatalogPage extends Omit<ITerminalChoice, "id"> {
	/** 确认当前字段或执行该页的操作 */
	readonly pick: (index: number, answer?: string) => void | Promise<void>;
	/** 退回上一层并丢弃离开的编辑草稿 */
	readonly back: () => void;
}

interface IFieldAction extends ISettingsItem {
	/** 在当前列表内显示的字段或操作 */
	readonly label: string;
	/** 打开编辑器或直接执行操作 */
	readonly choose: () => void | Promise<void>;
}

interface IFormSelection {
	/** 返回刚编辑的字段时保持焦点 */
	index: number;
}

interface IProviderEdit extends IFormSelection {
	/** 配置文件中唯一的网关键 */
	id: string;
	/** 是否要新增网关，现有的网关键不可修改 */
	readonly create: boolean;
	/** 等待确认后写入的连接设置 */
	draft: IEditableProviderDraft;
	/** 最近保存的凭据是否可用 */
	readonly credentialState: IEditableProvider["credentialState"];
	/** 文件中已有凭据或环境变量引用 */
	readonly hasApiKey: boolean;
}

interface IModelEdit extends IFormSelection {
	/** 模型所在网关 */
	readonly provider: IEditableProvider;
	/** CLI 和会话日志保存的稳定 profile ID */
	profile: string;
	/** 是否要新增模型，现有的 profile ID 不可修改 */
	readonly create: boolean;
	/** 保存前可自由改动的模型元数据 */
	draft: IEditableModelDraft;
}

const providerTypes: readonly TModelProvider[] = ["openai", "deepseek", "openai-compatible"];
const apiTypes: readonly TModelApiType[] = ["chat-completions", "responses"];
const reasoningLevels: readonly TReasoningEffort[] = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
const credentialLabels: Readonly<Record<IEditableProvider["credentialState"], string>> = {
	missing: "引用未设置", invalid: "配置无效", ready: "已配置",
};

/**
 * 展示公开的网关凭据状态，不读取密钥或环境变量名
 * @param provider 网关的凭据状态与是否保存过凭据
 */
function gatewayCredentialLabel(provider: Pick<IEditableProvider, "credentialState" | "hasApiKey">): string {
	return provider.hasApiKey ? credentialLabels[provider.credentialState] : "未配置";
}

/**
 * 将 token 上限或可清空的正整数从单行文本转换为模型字段
 * @param value 输入的原始上限，去除两端空白后校验
 */
function tokenLimit(value: string): number | undefined {
	if (value === "") {
		return undefined;
	}

	const number: number = Number(value);
	if (!/^\d+$/u.test(value) || !Number.isSafeInteger(number) || number < 1) {
		throw new Error("请输入正整数，或留空以使用默认值。");
	}

	return number;
}

/**
 * 将逗号分隔的推理档位校验为支持列表
 * @param value 用户输入的可选推理档位名称
 */
function effortList(value: string): readonly TReasoningEffort[] | undefined {
	if (value === "") {
		return undefined;
	}

	const values: TReasoningEffort[] = [];
	for (const part of new Set(value.split(/[\s,、，]+/u))) {
		/**
		 * 找到与用户输入完全匹配的推理档位
		 * @param level CLI 支持的推理档位
		 */
		function matches(level: TReasoningEffort): boolean {
			return level === part;
		}

		const effort: TReasoningEffort | undefined = reasoningLevels.find(matches);
		if (effort === undefined) {
			throw new Error(`可选档位为 ${reasoningLevels.join("、")}，请用逗号分隔。`);
		}

		values.push(effort);
	}

	return values;
}

/** 浏览并编辑用户设置中的网关与模型 */
export class CatalogSettings {
	readonly #profiles: ModelProfiles;
	readonly #show: (page: ICatalogPage) => void;
	readonly #changed: () => void;
	readonly #back: () => void;
	#keyChange: string | undefined;

	/**
	 * 连接设置页面与已封装的用户设置存储
	 * @param profiles 当前项目看到的用户模型目录
	 * @param show 用新确认编号渲染一个页面
	 * @param changed 更新下一轮的配置版本
	 * @param back 回到设置首页
	 */
	public constructor(
		profiles: ModelProfiles, show: (page: ICatalogPage) => void, changed: () => void, back: () => void,
	) {
		this.#profiles = profiles;
		this.#show = show;
		this.#changed = changed;
		this.#back = back;
	}

	/** 打开服务商列表和新增网关入口 */
	public open(): void {
		const fields: IFieldAction[] = [{ label: "新增网关", choose: this.#openProviderEdit.bind(this) }];
		for (const entry of this.#profiles.providerEntries()) {
			fields.push({ label: entry.name, value: `${String(entry.models.length)} 个模型 · ${gatewayCredentialLabel(entry)}`,
				detail: entry.baseURL,
				choose: this.#openProvider.bind(this, entry.id) });
		}

		this.#list("设置 › 提供商与模型", fields, this.#back);
	}

	/**
	 * 浏览一个网关的模型，提供新增模型或编辑网关连接信息的入口
	 * @param providerId 用户配置中网关的稳定键
	 * @param notice 最近保存动作的反馈
	 */
	#openProvider(providerId: string, notice?: string): void {
		/**
		 * 找到本次要打开的网关，返回保存后最新数据
		 * @param entry 当前目录中的网关
		 */
		function match(entry: IEditableProvider): boolean {
			return entry.id === providerId;
		}

		const provider: IEditableProvider | undefined = this.#profiles.providerEntries().find(match);
		if (provider === undefined) {
			this.open();
			return;
		}

		const fields: IFieldAction[] = [
			{ label: "新增模型", choose: this.#openModelEdit.bind(this, provider) },
			{ label: "编辑网关", value: `${provider.apiType} · API Key ${gatewayCredentialLabel(provider)}`,
				detail: provider.baseURL,
				choose: this.#openProviderEdit.bind(this, provider) },
		];
		for (const model of provider.models) {
			fields.push({ label: model.name, value: model.id,
				choose: this.#openModelEdit.bind(this, provider, model) });
		}

		this.#list(`提供商与模型 › ${provider.name}`, fields, this.open.bind(this), notice);
	}

	/**
	 * 从已保存的网关参数或空白模板开始编辑
	 * @param provider 现有网关的数据，省略时新增一个网关
	 */
	#openProviderEdit(provider?: IEditableProvider): void {
		this.#keyChange = undefined;
		const draft: IEditableProviderDraft = provider === undefined
			? { name: "", type: "openai-compatible", apiType: "chat-completions", baseURL: "" }
			: { name: provider.name, type: provider.type, apiType: provider.apiType, baseURL: provider.baseURL };
		this.#providerForm({ id: provider?.id ?? "", create: provider === undefined, draft, index: 0,
			credentialState: provider?.credentialState ?? "missing", hasApiKey: provider?.hasApiKey ?? false });
	}

	/**
	 * 编辑网关字段，在确认保存前只更新临时连接设置
	 * @param editor 当前正在编辑的网关草稿
	 */
	#providerForm(editor: IProviderEdit): void {
		const draft: IEditableProviderDraft = editor.draft;
		const form: () => void = this.#providerForm.bind(this, editor);
		/** 放弃网关修改时清除暂存的 API Key */
		function back(this: CatalogSettings): void {
			this.#keyChange = undefined;
			if (editor.create) {
				this.open();
			} else {
				this.#openProvider(editor.id);
			}
		}

		/**
		 * 为新网关暂存配置文件中的标识
		 * @param value 用户选择的网关键
		 */
		function setId(value: string): void {
			editor.id = value;
		}

		/**
		 * 暂存网关名称或 URL
		 * @param field 当前编辑的文本字段
		 * @param value 将要应用的新值
		 */
		function setText(field: "name" | "baseURL", value: string): void {
			editor.draft = { ...editor.draft, [field]: value };
		}

		/**
		 * 暂存 API 提供商类型
		 * @param type 选择用于识别网关能力的提供商类型
		 */
		function setType(type: TModelProvider): void {
			editor.draft = { ...editor.draft, type, ...(type === "deepseek" ? { apiType: "chat-completions" } : {}) };
		}

		/**
		 * 暂存实际发送的 API 协议
		 * @param apiType 选择的网关协议
		 */
		function setApiType(apiType: TModelApiType): void {
			editor.draft = { ...editor.draft, apiType };
		}

		/** 保存网关和共享密钥，再浏览该网关的模型 */
		async function save(this: CatalogSettings): Promise<void> {
			await this.#profiles.saveProvider(editor.id, editor.draft, { create: editor.create,
				...(this.#keyChange === undefined ? {} : { apiKey: this.#keyChange }) });
			this.#keyChange = undefined;
			this.#changed();
			this.#openProvider(editor.id, "已保存网关，从下一轮生效。");
		}

		const protocols: readonly TModelApiType[] = draft.type === "deepseek" ? ["chat-completions"] : apiTypes;
		const fields: IFieldAction[] = [];
		if (editor.create) {
			fields.push(this.#textField("网关 ID", editor.id, setId, form));
		}

		fields.push(this.#textField("网关名称", draft.name, setText.bind(undefined, "name"), form),
			this.#selectField("提供商类型", draft.type, providerTypes, setType, form),
			this.#selectField("API 协议", draft.apiType, protocols, setApiType, form),
			this.#textField("网关地址", draft.baseURL, setText.bind(undefined, "baseURL"), form),
			{ label: "API Key", value: this.#credentialStatus(editor), choose: this.#keyForm.bind(this, editor) },
			{ label: "保存网关", choose: save.bind(this) });
		this.#list(editor.create ? "新增网关" : `编辑网关 › ${editor.id}`, fields, back.bind(this), undefined, editor);
	}

	/**
	 * 载入一个模型的公开设置
	 * @param provider 模型归属的网关
	 * @param entry 要编辑的模型数据，省略时从空白模型开始
	 */
	#openModelEdit(provider: IEditableProvider, entry?: IEditableModel): void {
		const draft: IEditableModelDraft = entry === undefined ? { id: "", name: "", toolCalling: true } : {
			id: entry.id, name: entry.name, toolCalling: entry.toolCalling, contextWindow: entry.contextWindow,
			maxOutputTokens: entry.maxOutputTokens, reasoningEfforts: entry.reasoningEfforts,
			reasoningEffort: entry.reasoningEffort, webSearch: entry.webSearch, deepseekChat: entry.deepseekChat,
		};
		this.#modelForm({ provider, profile: entry?.profile ?? "", create: entry === undefined, draft, index: 0 });
	}

	/**
	 * 编辑模型的稳定标识、能力及 token 预算，确认后一次提交
	 * @param editor 当前模型草稿
	 */
	#modelForm(editor: IModelEdit): void {
		const { draft, provider }: IModelEdit = editor;
		const form: () => void = this.#modelForm.bind(this, editor);
		const back: () => void = this.#openProvider.bind(this, provider.id);

		/**
		 * 暂存新模型使用的 profile ID
		 * @param value 新 profile 的配置文件键
		 */
		function setProfile(value: string): void {
			editor.profile = value;
		}

		/**
		 * 暂存模型的 API ID 或显示名称
		 * @param field 要修改的必填文本字段
		 * @param value 用户确认的新值
		 */
		function setText(field: "id" | "name", value: string): void {
			editor.draft = { ...editor.draft, [field]: value };
		}

		/**
		 * 暂存用户填写的 token 上限
		 * @param field 上下文或输出预算字段
		 * @param value 原始数字字符串或空值
		 */
		function setLimit(field: "contextWindow" | "maxOutputTokens", value: string): void {
			editor.draft = { ...editor.draft, [field]: tokenLimit(value) };
		}

		/**
		 * 暂存可用的推理档位，网关能力仍由保存时的校验确认
		 * @param value 输入的档位列表
		 */
		function setEfforts(value: string): void {
			editor.draft = { ...editor.draft, reasoningEfforts: effortList(value) };
		}

		/**
		 * 暂存默认推理档位，选择网关默认时清除显式配置
		 * @param reasoningEffort 用户选中的模型档位
		 */
		function setEffort(reasoningEffort: TReasoningEffort | undefined): void {
			editor.draft = { ...editor.draft, reasoningEffort };
		}

		/**
		 * 暂存模型是否能够发起函数调用
		 * @param toolCalling 当前模型声明的工具调用能力
		 */
		function setToolCalling(toolCalling: boolean): void {
			editor.draft = { ...editor.draft, toolCalling };
		}

		/**
		 * 暂存模型能力开关
		 * @param field 对应的模型能力字段
		 * @param enabled 新值，省略表示由网关决定
		 */
		function setCapability(field: "webSearch" | "deepseekChat", enabled: boolean | undefined): void {
			editor.draft = { ...editor.draft, [field]: enabled };
		}

		/** 保存模型后立即刷新可选目录及下一轮模型 */
		async function save(this: CatalogSettings): Promise<void> {
			await this.#profiles.saveModel(provider.id, editor.profile, editor.draft, { create: editor.create });
			this.#changed();
			this.#openProvider(provider.id, "已保存模型，从下一轮生效。");
		}

		const fields: IFieldAction[] = [];
		if (editor.create) {
			fields.push(this.#textField("Profile ID", editor.profile, setProfile, form));
		}

		fields.push(this.#textField("模型名称", draft.name, setText.bind(undefined, "name"), form),
			this.#textField("API 模型 ID", draft.id, setText.bind(undefined, "id"), form),
			this.#textField("上下文 token 上限", draft.contextWindow?.toString() ?? "",
				setLimit.bind(undefined, "contextWindow"), form, "留空使用默认值"),
			this.#textField("输出 token 上限", draft.maxOutputTokens?.toString() ?? "",
				setLimit.bind(undefined, "maxOutputTokens"), form, "留空使用默认值"),
			this.#textField("支持的推理档位", draft.reasoningEfforts?.join(", ") ?? "", setEfforts, form,
				"用逗号分隔，例如 low, medium, high"),
			this.#selectField("默认推理档位", draft.reasoningEffort,
				[undefined, ...(draft.reasoningEfforts ?? reasoningLevels)], setEffort, form),
			this.#selectField("工具调用", draft.toolCalling, [true, false], setToolCalling, form),
			this.#selectField("原生网页搜索", draft.webSearch, [undefined, true, false],
				setCapability.bind(undefined, "webSearch"), form));
		if (provider.type === "openai-compatible" && provider.apiType === "chat-completions") {
			fields.push(this.#selectField("DeepSeek 思考协议", draft.deepseekChat, [undefined, true, false],
				setCapability.bind(undefined, "deepseekChat"), form));
		}

		fields.push({ label: "保存模型", choose: save.bind(this) });
		this.#list(editor.create ? `新增模型 › ${provider.name}` : `编辑模型 › ${editor.profile}`,
			fields, back, undefined, editor);
	}

	/**
	 * 获取凭据的显示状态，页面从未接触原始字符串
	 * @param editor 当前网关的原凭据状态
	 */
	#credentialStatus(editor: IProviderEdit): string {
		return this.#keyChange === undefined ? gatewayCredentialLabel(editor)
			: this.#keyChange === "" ? "待清空" : "待保存";
	}

	/**
	 * 选择替换或移除密钥，保存网关前不会写文件
	 * @param editor 正在编辑的网关公开草稿
	 */
	#keyForm(editor: IProviderEdit): void {
		const back: () => void = this.#providerForm.bind(this, editor);
		/** 清除密钥的意图只有在网关提交时才会写入配置 */
		function clear(this: CatalogSettings): void {
			this.#keyChange = "";
			back();
		}

		this.#list("网关 › API Key", [
			{ label: "输入或替换 API Key", value: this.#credentialStatus(editor),
				detail: "此密钥供同一网关的所有模型使用。",
				choose: this.#editKey.bind(this, editor) },
			{ label: "清空 API Key", choose: clear.bind(this) },
		], back);
	}

	/**
	 * 暂存遮罩输入的凭据，原始字符始终留在私有字段中
	 * @param editor 正在编辑的网关公开草稿
	 */
	#editKey(editor: IProviderEdit): void {
		/**
		 * 记录用户提交的密钥或引用，等待保存网关
		 * @param index 确认录入使用的唯一操作索引
		 * @param answer 仅在该回调中短暂可见的凭据内容
		 */
		function pick(this: CatalogSettings, index: number, answer?: string): void {
			if (index === 0) {
				if ((answer?.trim() ?? "") === "") {
					throw new Error("请粘贴密钥或环境变量引用，清空可返回上一层操作。");
				}

				this.#keyChange = answer?.trim();
				this.#providerForm(editor);
			}
		}

		const variable: string = "OPENAI_API_KEY";
		this.#show({ title: "网关 › 输入 API Key", text: `可以粘贴密钥，或输入完整环境变量引用 \${${variable}}。`,
			options: ["确认输入"], freeTextIndex: 0, menu: { back: true, secretInput: true },
			pick: pick.bind(this), back: this.#keyForm.bind(this, editor) });
	}

	/**
	 * 建立一个单行文本字段的本地操作
	 * @param label 字段标签
	 * @param value 当前公开值
	 * @param update 保存到草稿的函数
	 * @param back 返回字段列表的动作
	 * @param placeholder 输入格式提示
	 */
	#textField(
		label: string, value: string, update: (value: string) => void, back: () => void,
		placeholder?: string,
	): IFieldAction {
		/** 打开文本编辑器，Enter 仅将该字段保存到草稿 */
		function edit(this: CatalogSettings): void {
			/**
			 * 更新表单草稿并返回字段列表
			 * @param index 文本编辑的固定确认操作
			 * @param answer 用户提交的新值
			 */
			function pick(index: number, answer?: string): void {
				if (index === 0) {
					update(answer?.trim() ?? "");
					back();
				}
			}

			this.#show({ title: label, options: ["确认字段"], freeTextIndex: 0, menu: { back: true, editValue: value },
				...(placeholder === undefined ? {} : { freeTextPlaceholder: placeholder }), pick, back });
		}

		return { label, value: value === "" ? "未设置" : value, choose: edit.bind(this) };
	}

	/**
	 * 建立枚举或开关字段的操作
	 * @param label 字段标签
	 * @param value 当前选项
	 * @param choices 此字段允许的选择
	 * @param update 确认后更新草稿的函数
	 * @param back 返回字段列表的动作
	 */
	#selectField<T extends string | boolean | undefined>(
		label: string, value: T, choices: readonly T[], update: (value: T) => void, back: () => void,
	): IFieldAction {
		/**
		 * 以相同文案展示选项和选中的当前值
		 * @param choice 要展示的真实选项值
		 */
		function optionLabel(choice: T): string {
			return choice === undefined ? "网关默认" : choice === true ? "开启" : choice === false ? "关闭" : choice;
		}

		/** 打开枚举列表并高亮当前值 */
		function edit(this: CatalogSettings): void {
			/**
			 * 暂存选中的枚举值
			 * @param index 用户选中的选项索引
			 */
			function pick(index: number): void {
				// 控制器已核验索引存在，undefined 是显式可选的网关默认值
				update(choices[index] as T);
				back();
			}

			this.#show({ title: label, options: choices.map(optionLabel), menu: { back: true,
				selected: choices.indexOf(value) }, pick, back });
		}

		return { label, value: optionLabel(value), choose: edit.bind(this) };
	}

	/**
	 * 构建只含公开字段的设置列表，不将编辑草稿暴露给渲染器
	 * @param title 当前页面标题
	 * @param fields 可选择的字段和操作
	 * @param back 返回上一级的动作
	 * @param notice 新近完成的保存反馈
	 * @param focus 当前表单上一次编辑的字段
	 */
	#list(
		title: string, fields: readonly IFieldAction[], back: () => void, notice?: string, focus?: IFormSelection,
	): void {
		/**
		 * 提取用同一索引展示的公开标签
		 * @param field 当前字段或操作
		 */
		function label(field: IFieldAction): string {
			return field.label;
		}

		/**
		 * 只发送渲染该行需要的公开数据
		 * @param field 当前列表中的一行
		 */
		function item(field: IFieldAction): ISettingsItem {
			return { value: field.value, detail: field.detail, keywords: field.keywords };
		}

		/**
		 * 打开用户确认的字段或操作
		 * @param index 与渲染列表绑定的操作序号
		 */
		function pick(index: number): void | Promise<void> {
			if (focus !== undefined) {
				focus.index = index;
			}

			return fields[index]?.choose();
		}

		this.#show({ title, options: fields.map(label),
			menu: { back: true, items: fields.map(item), notice, ...(focus === undefined ? {} : { selected: focus.index }) },
			pick, back });
	}
}
