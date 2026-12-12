import { readFile, unlink } from "node:fs/promises";

import { z } from "zod";

import {
	modelSettings, parseSettingsText, providerSettings, SETTINGS_EXAMPLE_PATH, settingsLabel, type TUserSettings,
	userSettings, withSettingsWriteLock, writeSettingsAtomically,
} from "./settings.js";

// 安装要求整个目录符合当前结构，运行时仍可逐个诊断模型
const installationSettings: z.ZodType<TUserSettings> = userSettings.extend({
	providers: z.record(settingsLabel, providerSettings.extend({
		models: z.record(settingsLabel, modelSettings),
	})).optional(),
});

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
 * 仅在首次安装时创建用户设置，已有文件通过校验后原样保留
 * @param path 与候选程序共用的用户级设置路径
 * @param activate 发布已准备好的版本指针
 */
export async function installUserSettings(path: string, activate: () => void | Promise<void>): Promise<void> {
	/**
	 * 在同一把锁内校验设置并切换版本，避免与界面保存交错
	 * @param target 用户设置的实际文件路径
	 */
	async function install(target: string): Promise<void> {
		const current: Buffer | undefined = await readSettingsBytes(target);
		const source: Buffer = current ?? await readFile(SETTINGS_EXAMPLE_PATH);
		const origin: string = current === undefined ? SETTINGS_EXAMPLE_PATH : path;
		const invalid: string | undefined = parseSettingsText(source.toString("utf8"), origin, installationSettings).error;
		if (invalid !== undefined) {
			throw new Error(invalid);
		}

		if (current !== undefined) {
			await activate();
			return;
		}

		await writeSettingsAtomically(target, source, true);
		try {
			await activate();
		} catch (error) {
			// 仅撤销这次首装创建的模板，保留外部编辑器刚写入的内容
			const saved: Buffer | undefined = await readSettingsBytes(target);
			if (saved?.equals(source) === true) {
				await unlink(target);
			}

			throw error;
		}
	}

	await withSettingsWriteLock(path, install);
}
