import { readFile, unlink } from "node:fs/promises";

import {
	credentialVariablePattern, invalidSettingsField, modelSettings, providerSettings, SETTINGS_EXAMPLE_PATH,
	SETTINGS_SCHEMA_VERSION, settingsObject, userSettings, withSettingsWriteLock, writeSettingsAtomically,
} from "./settings.js";

/**
 * 核对要发布的设置结构，诊断只引用字段和配置路径
 * @param value 解析或迁移完成的候选配置
 * @param path 供用户定位问题的设置文件路径
 */
function validateSettings(value: unknown, path: string): void {
	const user: ReturnType<typeof userSettings.safeParse> = userSettings.safeParse(value);
	if (!user.success) {
		throw new Error(`配置文件 ${path} 的${invalidSettingsField(user.error)}无效。`);
	}

	for (const [id, entry] of Object.entries(user.data.providers ?? {})) {
		const provider: ReturnType<typeof providerSettings.safeParse> = providerSettings.safeParse(entry);
		if (!provider.success) {
			throw new Error(`配置文件 ${path} 的 providers.${id}.${invalidSettingsField(provider.error)}无效。`);
		}

		for (const [profile, details] of Object.entries(provider.data.models)) {
			const model: ReturnType<typeof modelSettings.safeParse> = modelSettings.safeParse(details);
			if (!model.success) {
				const field: string = invalidSettingsField(model.error);
				throw new Error(`配置文件 ${path} 的 providers.${id}.models.${profile} 的${field}无效。`);
			}
		}
	}
}

/**
 * 把旧凭据转换成提供商和 Laminar 共用的字符串字段
 * @param record 包含旧配置项的对象
 * @param location 可安全展示的配置字段路径
 * @returns 原有实际密钥或环境变量引用
 */
function legacyKey(record: Record<string, unknown>, location: string): string | undefined {
	const apiKey: unknown = record["apiKey"];
	const apiKeyEnv: unknown = record["apiKeyEnv"];
	if (apiKeyEnv !== undefined) {
		if (apiKey !== undefined || typeof apiKeyEnv !== "string" || !credentialVariablePattern.test(apiKeyEnv)) {
			throw new Error(`${location} 的旧凭据字段无效，原配置已保留。`);
		}

		return "${" + apiKeyEnv + "}";
	}

	if (apiKey !== undefined && typeof apiKey !== "string") {
		throw new Error(`${location} 的 apiKey 必须是字符串。`);
	}

	return apiKey;
}

/**
 * 归并旧模型密钥与提供商密钥，遇到不同的非空值时保留原文件
 * @param user 使用旧凭据结构的用户配置
 * @param path 用于报告问题的文件位置
 */
function migrateLegacyCredentials(user: Record<string, unknown>, path: string): void {
	const providers: Record<string, unknown> | undefined = settingsObject(user["providers"]);
	for (const [id, value] of Object.entries(providers ?? {})) {
		const provider: Record<string, unknown> | undefined = settingsObject(value);
		const models: Record<string, unknown> | undefined = settingsObject(provider?.["models"]);
		if (provider === undefined || models === undefined) {
			continue;
		}

		const location: string = `${path} 中的 providers.${id}`;
		let shared: string | undefined = legacyKey(provider, location)?.trim();
		for (const [name, raw] of Object.entries(models)) {
			const model: Record<string, unknown> | undefined = settingsObject(raw);
			if (model !== undefined) {
				const key: string | undefined = legacyKey(model, `${location}.models.${name}`)?.trim();
				if (key !== undefined && key !== "") {
					if (shared !== undefined && shared !== "" && key !== shared) {
						throw new Error(`${location} 有不同的 API Key，请统一密钥或拆分提供商。原配置已保留。`);
					}

					shared = key;
				}

				delete model["apiKey"];
				delete model["apiKeyEnv"];
			}
		}

		provider["apiKey"] = shared ?? "";
		delete provider["apiKeyEnv"];
	}

	const laminar: Record<string, unknown> | undefined = settingsObject(user["laminar"]);
	if (laminar !== undefined) {
		const key: string | undefined = legacyKey(laminar, `${path} 中的 laminar`);
		if (key !== undefined) {
			laminar["apiKey"] = key;
		}

		delete laminar["apiKeyEnv"];
	}
}

/**
 * 校验 JSON 并按已知版本迁移，当前版本直接保留原始字节
 * @param source 用户文件或示例的原始字节
 * @param path 可展示的配置来源
 * @returns 有字段变化时的新版 JSON
 */
function migrateContents(source: Buffer, path: string): Buffer | undefined {
	let raw: unknown;
	try {
		raw = JSON.parse(source.toString("utf8").replace(/^\uFEFF/u, ""));
	} catch {
		throw new Error(`配置文件 ${path} 不是有效的 JSON，原配置已保留。`);
	}

	const settings: Record<string, unknown> | undefined = settingsObject(raw);
	if (settings === undefined) {
		throw new Error(`配置文件 ${path} 必须包含 JSON 对象。`);
	}

	const version: unknown = settings["schemaVersion"];
	if (version === SETTINGS_SCHEMA_VERSION) {
		validateSettings(settings, path);
		return undefined;
	}

	if (version !== undefined && version !== 0 && version !== 1) {
		throw new Error(`无法识别配置文件 ${path} 的 schemaVersion，原配置已保留。`);
	}

	migrateLegacyCredentials(settings, path);
	settings["schemaVersion"] = SETTINGS_SCHEMA_VERSION;
	validateSettings(settings, path);
	return Buffer.from(`${JSON.stringify(settings, undefined, "\t")}\n`, "utf8");
}

/**
 * 读取原始设置，区分未创建的文件与其他读入错误
 * @param path 要检查的设置文件位置
 */
async function readSettingsBytes(path: string): Promise<Buffer | undefined> {
	try {
		return await readFile(path);
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") {
			return undefined;
		}

		throw new Error(`无法读取配置文件 ${path}。`, { cause: error });
	}
}

/**
 * 激活失败时恢复安装前的字节，保留其他编辑器并发保存的内容
 * @param path 已更新的设置文件
 * @param before 原始内容，首次安装时文件不存在
 * @param written 这次安装写入的内容
 */
async function restoreSettings(path: string, before: Buffer | undefined, written: Buffer): Promise<void> {
	const current: Buffer | undefined = await readSettingsBytes(path);
	if (current?.equals(written) !== true) {
		throw new Error(`安装期间设置文件 ${path} 已被修改，请检查配置后重试。`);
	}

	if (before === undefined) {
		await unlink(path);
	} else {
		await writeSettingsAtomically(path, before);
	}
}

/**
 * 初始化或升级用户设置，在同一写入事务中激活已经验证的候选版本
 * @param path 与候选程序共用的用户级设置路径
 * @param activate 发布已准备好的版本指针
 */
export async function installUserSettings(path: string, activate: () => void | Promise<void>): Promise<void> {
	/**
	 * 拿到写锁后计算新设置，只有发生结构变化才写入
	 * @param target 用户设置的实际文件路径
	 */
	async function install(target: string): Promise<void> {
		const before: Buffer | undefined = await readSettingsBytes(target);
		const source: Buffer = before ?? await readFile(SETTINGS_EXAMPLE_PATH);
		const updated: Buffer | undefined = migrateContents(source, before === undefined ? SETTINGS_EXAMPLE_PATH : path);
		const written: Buffer | undefined = before === undefined ? updated ?? source : updated;
		if (written !== undefined) {
			await writeSettingsAtomically(target, written, before === undefined);
		}

		try {
			await activate();
		} catch (error) {
			if (written !== undefined) {
				await restoreSettings(target, before, written);
			}

			throw error;
		}
	}

	await withSettingsWriteLock(path, install);
}
