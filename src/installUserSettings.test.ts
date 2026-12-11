/* eslint-disable no-template-curly-in-string -- 迁移断言需要检查 JSON 中的环境变量引用原文 */
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { installUserSettings } from "./installUserSettings.js";
import { SETTINGS_EXAMPLE_PATH } from "./settings.js";

/**
 * 创建各测试独用的用户设置路径
 * @param context 用于在测试结束时清理文件
 */
async function settingsFixture(context: TestContext): Promise<string> {
	const root: string = await mkdtemp(join(tmpdir(), "nano-install-settings-"));
	/** 清理测试创建的用户配置 */
	async function cleanup(): Promise<void> {
		await rm(root, { recursive: true, force: true, maxRetries: 3 });
	}

	context.after(cleanup);
	return join(root, "settings.json");
}

/**
 * 验证首装、升级和重复安装在切换前都提供可读的新版配置
 * @param context 注册本测试的配置文件清理
 */
async function initializeAndMigrate(context: TestContext): Promise<void> {
	const path: string = await settingsFixture(context);
	const example: Buffer = await readFile(SETTINGS_EXAMPLE_PATH);
	/** 在激活入口验证首次安装已经准备好模板 */
	async function checkFirstInstall(): Promise<void> {
		assert.deepEqual(await readFile(path), example);
	}

	await installUserSettings(path, checkFirstInstall);
	const model = { id: "gateway-model", name: "Gateway", toolCalling: true } satisfies Readonly<Record<string, unknown>>;
	const provider = {
		name: "Custom", type: "openai-compatible", apiType: "chat-completions", baseURL: "http://127.0.0.1/v1",
		models: { shared: model, blank: { ...model, apiKey: "" }, direct: { ...model, apiKey: "${CUSTOM_KEY}" } },
		apiKeyEnv: "CUSTOM_KEY",
	} satisfies Readonly<Record<string, unknown>>;
	await writeFile(path, JSON.stringify({
		defaultProfile: "blank", webSearch: false, providers: { custom: provider },
		window: { columns: 99, rows: 34 }, laminar: { apiKeyEnv: "LMNR_FIXTURE_KEY" },
	}));

	/** 通过安装回调验证设置字段已迁移且没有引入示例模型 */
	async function checkUpgrade(): Promise<void> {
		const upgraded: unknown = JSON.parse(await readFile(path, "utf8"));
		assert.deepEqual(upgraded, {
			schemaVersion: 2, defaultProfile: "blank", webSearch: false,
			providers: { custom: {
				name: provider.name, type: provider.type, apiType: provider.apiType, baseURL: provider.baseURL,
				apiKey: "${CUSTOM_KEY}", models: { shared: model, blank: model, direct: model },
			} },
			window: { columns: 99, rows: 34 }, laminar: { apiKey: "${LMNR_FIXTURE_KEY}" },
		});
	}

	await installUserSettings(path, checkUpgrade);
	const current: Buffer = await readFile(path);
	await installUserSettings(path, checkUpgrade);
	assert.deepEqual(await readFile(path), current);
}

/**
 * 验证版本 1 的模型密钥可以归并，同提供商的不同密钥会阻止安装
 * @param context 用于清理隔离的设置文件
 */
async function consolidateModelCredentials(context: TestContext): Promise<void> {
	const path: string = await settingsFixture(context);
	const model = { id: "shared", name: "Shared", toolCalling: true } satisfies Readonly<Record<string, unknown>>;
	const sharedProvider = {
		name: "Fixture", type: "openai-compatible", apiType: "chat-completions", baseURL: "http://127.0.0.1/v1",
	} satisfies Readonly<Record<string, string>>;
	const distinct: string = JSON.stringify({ schemaVersion: 1, providers: { fixture: {
		...sharedProvider, models: { first: { ...model, apiKey: "fixture-key-one" },
			second: { ...model, apiKey: "fixture-key-two" } },
	} } });
	await writeFile(path, distinct);
	/** 密钥冲突时必须在激活之前停止 */
	function unexpectedActivation(): never {
		return assert.fail("不同模型密钥不可静默归并");
	}

	/**
	 * 检查诊断有定位和解决方式，同时保持密钥脱敏
	 * @param error 升级过程中返回的诊断
	 */
	function conflict(error: unknown): boolean {
		return error instanceof Error && /providers\.fixture.+统一密钥或拆分提供商/u.test(error.message)
			&& !/fixture-key-one|fixture-key-two/u.test(error.message);
	}

	await assert.rejects(installUserSettings(path, unexpectedActivation), conflict);
	assert.equal(await readFile(path, "utf8"), distinct);

	await writeFile(path, JSON.stringify({ schemaVersion: 1, providers: { fixture: {
		...sharedProvider, models: { first: { ...model, apiKey: "fixture-key-one" },
			second: { ...model, apiKey: "" }, third: { ...model, apiKey: "fixture-key-one" } },
	} } }));
	/** 核对激活前仅保留提供商级的单一密钥 */
	async function verifyConsolidated(): Promise<void> {
		const migrated: unknown = JSON.parse(await readFile(path, "utf8"));
		assert.deepEqual(migrated, { schemaVersion: 2, providers: { fixture: {
			...sharedProvider, apiKey: "fixture-key-one", models: { first: model, second: model, third: model },
		} } });
	}

	await installUserSettings(path, verifyConsolidated);
}

/**
 * 验证无法迁移的配置文件不影响正在使用的版本
 * @param context 注册本测试的配置文件清理
 */
async function protectsSettingsOnFailure(context: TestContext): Promise<void> {
	const path: string = await settingsFixture(context);
	/** 错误配置必须在触发激活之前被拒绝 */
	function unexpectedActivation(): never {
		return assert.fail("错误配置不可激活");
	}

	for (const invalid of ["{", "{\"schemaVersion\":42}", "{\"providers\":{\"broken\":{}}}"]) {
		await writeFile(path, invalid);
		await assert.rejects(installUserSettings(path, unexpectedActivation), /配置文件/u);
		assert.equal(await readFile(path, "utf8"), invalid);
	}

	const previous: string = "{\n  \"webSearch\":false\n}\n";
	await writeFile(path, previous);
	/** 模拟新程序版本指针发布失败 */
	function failActivation(): never {
		throw new Error("fixture activation failed");
	}

	await assert.rejects(installUserSettings(path, failActivation), /fixture activation failed/u);
	assert.equal(await readFile(path, "utf8"), previous);
}

void test("installUserSettings 首装使用示例，升级迁移 apiKey 并保留模型和窗口设置", initializeAndMigrate);
void test("installUserSettings 归并版本 1 的模型密钥，冲突时保留原文件", consolidateModelCredentials);
void test("installUserSettings 遇到未知配置或激活失败时保留原始字节", protectsSettingsOnFailure);
