import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { installUserSettings } from "./installUserSettings.js";
import { readUserSettings, SETTINGS_EXAMPLE_PATH, SETTINGS_SCHEMA_VERSION } from "./settings.js";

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
 * 验证首装创建模板，之后仅检查现有设置
 * @param context 注册本测试的配置文件清理
 */
async function initializeAndPreserve(context: TestContext): Promise<void> {
	const path: string = await settingsFixture(context);
	const example: Buffer = await readFile(SETTINGS_EXAMPLE_PATH);
	/** 在激活入口验证首次安装已经准备好模板 */
	async function checkFirstInstall(): Promise<void> {
		assert.deepEqual(await readFile(path), example);
	}

	await installUserSettings(path, checkFirstInstall);
	const model = { id: "gateway-model", name: "Gateway", toolCalling: true } satisfies Readonly<Record<string, unknown>>;
	const keyName: string = "CUSTOM_KEY";
	const provider = {
		name: "Custom", type: "openai-compatible", apiType: "chat-completions", baseURL: "http://127.0.0.1/v1",
		apiKey: `\${${keyName}}`, models: { shared: model },
	} satisfies Readonly<Record<string, unknown>>;
	const current: string = "\uFEFF" + JSON.stringify({
		schemaVersion: SETTINGS_SCHEMA_VERSION, defaultProfile: "shared", webSearch: false,
		providers: { custom: provider }, window: { columns: 99, rows: 34 }, laminar: { apiKey: "fixture-only-key" },
	}, undefined, 2) + "\r\n";
	await writeFile(path, current);
	let activated: number = 0;
	/** 有效配置不应被格式化、替换凭据或补入示例模型 */
	async function checkUpgrade(): Promise<void> {
		assert.equal(await readFile(path, "utf8"), current);
		activated++;
	}

	await installUserSettings(path, checkUpgrade);
	await installUserSettings(path, checkUpgrade);
	assert.equal(activated, 2);
	assert.equal(await readFile(path, "utf8"), current);
}

/**
 * 缺失版本、其他版本和错误凭据位置都不能通过安装校验
 * @param context 用于清理隔离的设置文件
 */
async function rejectInvalidSettings(context: TestContext): Promise<void> {
	const path: string = await settingsFixture(context);
	/** 错误配置必须在触发激活之前被拒绝 */
	function unexpectedActivation(): never {
		return assert.fail("错误配置不可激活");
	}

	for (const version of [undefined, 0, 1, SETTINGS_SCHEMA_VERSION + 1]) {
		const invalid: string = JSON.stringify({ schemaVersion: version, webSearch: false });
		await writeFile(path, invalid);
		await assert.rejects(installUserSettings(path, unexpectedActivation), /schemaVersion/u);
		assert.match((await readUserSettings(path)).error ?? "", /schemaVersion/u);
		assert.equal(await readFile(path, "utf8"), invalid);
	}

	const provider = {
		name: "Fixture", type: "openai-compatible", apiType: "chat-completions", baseURL: "http://127.0.0.1/v1",
		models: { primary: { id: "primary", name: "Primary", toolCalling: true } },
	} satisfies Readonly<Record<string, unknown>>;
	const schemaVersion: number = SETTINGS_SCHEMA_VERSION;
	const misplaced: string = "fixture-wrong-key";
	/**
	 * 不把凭据写到异常信息中
	 * @param error 安装校验返回的诊断
	 */
	function redacted(error: unknown): boolean {
		return error instanceof Error && error.message.includes(path) && !error.message.includes(misplaced);
	}

	for (const invalid of [
		"{", JSON.stringify({ schemaVersion, laminar: { apiKeyEnv: "UNSUPPORTED" } }),
		JSON.stringify({ schemaVersion, providers: { broken: {} } }),
		JSON.stringify({ schemaVersion, providers: { fixture: { ...provider, apiKeyEnv: "UNSUPPORTED" } } }),
		JSON.stringify({ schemaVersion, providers: { fixture: { ...provider, models: {
			primary: { ...provider.models.primary, apiKey: misplaced },
		} } } }),
	]) {
		await writeFile(path, invalid);
		await assert.rejects(installUserSettings(path, unexpectedActivation), redacted);
		assert.equal(await readFile(path, "utf8"), invalid);
	}
}

/**
 * 模拟版本激活失败，只有首装且内容仍为刚创建的模板时才删除文件
 * @param context 注册本测试的配置文件清理
 */
async function protectSettingsOnFailure(context: TestContext): Promise<void> {
	const path: string = await settingsFixture(context);
	const edited: string = JSON.stringify({ schemaVersion: SETTINGS_SCHEMA_VERSION, webSearch: false });
	/** 模拟新程序版本指针发布失败 */
	function failActivation(): never {
		throw new Error("fixture activation failed");
	}

	/** 模拟外部编辑器在安装期间修改模板 */
	async function editBeforeFailure(): Promise<void> {
		await writeFile(path, edited);
		failActivation();
	}

	await assert.rejects(installUserSettings(path, failActivation), /fixture activation failed/u);
	await assert.rejects(readFile(path), { code: "ENOENT" });
	await assert.rejects(installUserSettings(path, editBeforeFailure), /fixture activation failed/u);
	assert.equal(await readFile(path, "utf8"), edited);
	await assert.rejects(installUserSettings(path, failActivation), /fixture activation failed/u);
	assert.equal(await readFile(path, "utf8"), edited);
}

void test("installUserSettings 首装创建模板，重复安装原样保留当前配置与凭据", initializeAndPreserve);
void test("installUserSettings 拒绝缺失或错误的 schemaVersion 和失效凭据字段", rejectInvalidSettings);
void test("installUserSettings 激活失败仅清理未被编辑的首装模板", protectSettingsOnFailure);
