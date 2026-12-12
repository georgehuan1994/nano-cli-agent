/* eslint-disable no-template-curly-in-string -- 测试输入需要原样保存设置文件中的环境变量引用 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { generateText, type GenerateTextResult, type ToolSet } from "ai";

import { SETTINGS_SCHEMA_VERSION, type TUserSettings } from "../settings.js";
import { TerminalWindowSettings } from "../terminalWindowSettings.js";
import { createOpenAIModel } from "./config.js";
import { localChildEnvironment } from "./localEnvironment.js";
import {
	type IEditableModelDraft, type IEditableProviderDraft, type IModelSelection, type ModelProfiles, readModelProfiles,
} from "./profiles.js";
import type { ISessionWorkspace } from "./sessions/workspace.js";

const environment: NodeJS.ProcessEnv = {
	OPENAI_BASE_URL: "https://legacy.example.invalid/v1", OPENAI_MODEL: "legacy", OPENAI_API_KEY: "fake-legacy",
	NCA_TEST_PRIMARY_KEY: "fake-primary", NCA_TEST_SECONDARY_KEY: "fake-secondary",
	DEEPSEEK_SEARCH_API_KEY: "fake-search",
};

const model = {
	id: "primary", name: "Primary", contextWindow: 128_000,
	reasoningEfforts: ["low", "high"], reasoningEffort: "high", toolCalling: true,
} satisfies Readonly<Record<string, unknown>>;

const provider = {
	name: "Primary Gateway", type: "openai-compatible", apiType: "chat-completions",
	baseURL: "https://primary.example.invalid/v1/chat/completions/", apiKey: "${NCA_TEST_PRIMARY_KEY}",
	models: { primary: model },
} satisfies Readonly<Record<string, unknown>>;

interface IConfigFixture {
	/** 给项目 profile 来自工作树根的测试工作区 */
	readonly workspace: ISessionWorkspace;
	/** 临时用户配置文件的位置 */
	readonly userPath: string;
	/** 临时项目配置文件的位置 */
	readonly projectPath: string;
}

/**
 * 准备两个网关和从子目录启动的项目，测试结束后清理
 * @param context 用于注册临时文件清理的测试上下文
 */
async function configFixture(context: TestContext): Promise<IConfigFixture> {
	const root: string = await mkdtemp(join(tmpdir(), "nca-profile-test-"));
	/** 删除本测试私有的配置和工作区 */
	async function cleanup(): Promise<void> {
		await rm(root, { force: true, recursive: true });
	}

	context.after(cleanup);
	const project: string = join(root, "project");
	const executionRoot: string = join(project, "subdirectory");
	await Promise.all([mkdir(executionRoot, { recursive: true }), mkdir(join(project, ".nca"), { recursive: true })]);
	const userPath: string = join(root, "settings.json");
	const projectPath: string = join(project, ".nca", "settings.json");
	await writeFile(userPath, JSON.stringify({
		schemaVersion: SETTINGS_SCHEMA_VERSION,
		defaultProfile: "primary",
		providers: {
			primary: provider,
			secondary: {
				...provider, baseURL: "https://secondary.example.invalid/v1", apiKey: "${NCA_TEST_SECONDARY_KEY}",
				models: { secondary: { id: "secondary", name: "Secondary", contextWindow: 32_000, toolCalling: true } },
			},
		},
	}));
	await writeFile(projectPath, JSON.stringify({ defaultProfile: "secondary" }));
	return { workspace: { executionRoot, gitRoot: project }, userPath, projectPath };
}

/**
 * 核对各层选择顺序和用户配置缺失时的引导
 * @param context 负责夹具清理的测试上下文
 */
async function profilePrecedence(context: TestContext): Promise<void> {
	const { workspace, projectPath, userPath }: IConfigFixture = await configFixture(context);
	const catalog: ModelProfiles = await readModelProfiles(workspace, "secondary", {
		...environment, NCA_PROFILE: "primary",
	}, userPath);
	assert.equal(catalog.resolve().source, "argument");
	assert.equal(catalog.resolve().config?.modelName, "secondary");
	assert.equal(catalog.resolve("primary").source, "session");
	assert.equal(catalog.resolve("primary").config?.baseURL, "https://primary.example.invalid/v1");
	assert.equal(catalog.resolve("primary").credentialState, "ready");
	assert.deepEqual(catalog.list(), ["primary", "secondary"]);
	assert.equal(catalog.select("primary").searchSupported, false);
	assert.equal(catalog.resolve("primary", "low").config?.reasoningEffort, "low");

	const envOverride: ModelProfiles = await readModelProfiles(workspace, undefined, {
		...environment, NCA_PROFILE: "primary",
	}, userPath);
	assert.equal(envOverride.resolve().source, "environment");
	assert.equal(envOverride.resolve().config?.modelName, "primary");

	const projectDefault: ModelProfiles = await readModelProfiles(workspace, undefined, environment, userPath);
	assert.equal(projectDefault.resolve().source, "project");
	assert.equal(projectDefault.resolve().config?.modelName, "secondary");
	assert.equal(projectDefault.resolve().sourcePath, projectPath);

	await rm(projectPath);
	const userDefault: ModelProfiles = await readModelProfiles(workspace, undefined, environment, userPath);
	assert.equal(userDefault.resolve().source, "user");
	assert.equal(userDefault.resolve().config?.modelName, "primary");

	await rm(userPath);
	const missing: ModelProfiles = await readModelProfiles(workspace, undefined, environment, userPath);
	assert.equal(missing.resolve().config, undefined);
	assert.match(missing.resolve().error ?? "", /settings\.json/u);
}

/**
 * 核对已选择的 profile 失败时附有来源并去除凭据原值
 * @param context 负责夹具清理的测试上下文
 */
async function invalidProfile(context: TestContext): Promise<void> {
	const { workspace, projectPath, userPath }: IConfigFixture = await configFixture(context);
	const missing: ModelProfiles = await readModelProfiles(workspace, "missing", environment, userPath);
	assert.equal(missing.resolve().source, "argument");
	assert.equal(missing.resolve().config, undefined);
	assert.match(missing.resolve().error ?? "", /missing/u);
	assert.equal(missing.select("primary").config?.modelName, "primary");

	await writeFile(userPath, JSON.stringify({ schemaVersion: SETTINGS_SCHEMA_VERSION, providers: {
		primary: { ...provider, models: {
			badEffort: { ...model, reasoningEffort: "unknown" },
			badToolCapability: { ...model, toolCalling: false },
		} },
		badEndpoint: { ...provider,
			baseURL: "https://name:fake-embedded-key@gateway.example.invalid/v1", models: { badEndpoint: model } },
		unknownCredential: {
			...provider, apiKey: "${NCA_TEST_MISSING_KEY}", models: { unknownCredential: model },
		},
		prototypeCredential: {
			...provider, apiKey: "${constructor}", models: { prototypeCredential: model },
		},
	} }));
	const catalog: ModelProfiles = await readModelProfiles(workspace, undefined, environment, userPath);
	assert.match(catalog.select("badEffort").error ?? "", /reasoningEffort/u);
	const badEndpoint: IModelSelection = catalog.select("badEndpoint");
	assert.match(badEndpoint.error ?? "", /baseURL/u);
	assert.doesNotMatch(badEndpoint.error ?? "", /fake-embedded-key/u);
	assert.doesNotMatch(JSON.stringify(catalog.providerEntries()), /fake-embedded-key/u);
	const pending: IModelSelection = catalog.select("unknownCredential");
	assert.match(pending.error ?? "", /NCA_TEST_MISSING_KEY/u);
	assert.equal(pending.credentialState, "missing");
	assert.equal(pending.selectable, true);
	assert.equal(pending.modelName, "primary");
	assert.equal(pending.config, undefined);
	assert.equal(catalog.select("prototypeCredential").credentialState, "missing");
	assert.doesNotThrow(catalog.providerEntries.bind(catalog));
	await catalog.saveDefault("unknownCredential", "low");
	assert.match(catalog.select("badToolCapability").error ?? "", /工具调用/u);

	await writeFile(projectPath, JSON.stringify({ defaultProfile: "unknownCredential", baseURL: "ignored" }));
	const invalidProject: ModelProfiles = await readModelProfiles(workspace, undefined, environment, userPath);
	assert.equal(invalidProject.resolve().source, "project");
	assert.match(invalidProject.resolve().error ?? "", /\.nca[/\\]settings\.json/u);
	for (const value of ["fake-primary", "fake-secondary", "fake-search", "fake-legacy"]) {
		assert.doesNotMatch(JSON.stringify(localChildEnvironment(environment)), new RegExp(value, "u"));
	}
}

/**
 * 验证两个 profile 使用不同的网关和凭据，并按能力发送推理参数
 * @param context 负责还原 fetch 和清理配置的测试上下文
 */
async function useProfileGateways(context: TestContext): Promise<void> {
	const { workspace, userPath }: IConfigFixture = await configFixture(context);
	const models: ModelProfiles = await readModelProfiles(workspace, undefined, environment, userPath);
	const requests: string[] = [];
	/**
	 * 记录 SDK 的网关地址、身份验证和实际请求体
	 * @param input SDK 请求的目标地址
	 * @param options SDK 提供的请求头和请求体
	 */
	async function gateway(input: Parameters<typeof fetch>[0], options?: RequestInit): Promise<Response> {
		const request: Request = new Request(input, options);
		const name: string = new URL(request.url).hostname.split(".")[0] ?? "";
		const body: { model: string; reasoning_effort?: string } = (await request.json()) as
			{ model: string; reasoning_effort?: string };
		assert.equal(request.url, `https://${name}.example.invalid/v1/chat/completions`);
		assert.equal(request.headers.get("Authorization"), `Bearer fake-${name}`);
		assert.equal(body.model, name);
		assert.equal(body.reasoning_effort, name === "primary" ? "high" : undefined);
		requests.push(name);
		return Response.json({
			id: "test-completion", created: 1, model: name,
			choices: [{ index: 0, message: { role: "assistant", content: name }, finish_reason: "stop" }],
			usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
		});
	}

	context.mock.method(globalThis, "fetch", gateway);
	for (const name of ["primary", "secondary"]) {
		const selection: IModelSelection = models.select(name);
		assert.ok(selection.config);
		const result: GenerateTextResult<ToolSet, never> = await generateText({
			model: createOpenAIModel(selection.config), prompt: "test", maxRetries: 0,
		});
		assert.equal(result.text, name);
	}

	assert.deepEqual(requests, ["primary", "secondary"]);
}

/**
 * 验证示例初始化、设置并发保存和基于提供商的搜索状态
 * @param context 负责清理配置的测试上下文
 */
async function saveUserSettings(context: TestContext): Promise<void> {
	const { workspace, userPath }: IConfigFixture = await configFixture(context);
	await writeFile(userPath, JSON.stringify({ schemaVersion: SETTINGS_SCHEMA_VERSION, webSearch: true }));
	const catalog: ModelProfiles = await readModelProfiles(workspace, undefined, {
		OPENAI_API_KEY: "fixture-openai", DEEPSEEK_API_KEY: "fixture-deepseek",
	}, userPath);
	await catalog.createExample();
	await assert.rejects(catalog.createExample(), /已包含提供商/u);
	assert.equal(catalog.select("gpt-6.2-astra").config?.webSearch, true);
	assert.equal(catalog.select("deepseek-flash").config?.webSearch, true);

	const other: ModelProfiles = await readModelProfiles(workspace, undefined, environment, userPath);
	const window: TerminalWindowSettings = new TerminalWindowSettings(userPath);
	await Promise.all([catalog.saveDefault("gpt-6.2-astra", "high"), other.setWebSearch(false),
		window.save({ columns: 120, rows: 40 })]);
	await catalog.reload();
	assert.equal(catalog.select("gpt-6.2-astra").config?.webSearch, false);
	assert.equal(catalog.select("gpt-6.2-astra").config?.reasoningEffort, "high");
	assert.equal(catalog.select("deepseek-flash").config?.webSearch, false);
	assert.deepEqual(await window.read(), { columns: 120, rows: 40 });
	const saved: TUserSettings = JSON.parse(await readFile(userPath, "utf8")) as TUserSettings;
	assert.equal(saved.defaultProfile, "gpt-6.2-astra");
	assert.equal(saved.webSearch, false);
	assert.doesNotMatch(JSON.stringify(saved), /fixture-openai|fixture-deepseek/u);
}

/**
 * 验证编辑模型保留提供商的共享密钥
 * @param context 负责清理夹具的测试上下文
 */
async function editModelsWithoutLeakingKeys(context: TestContext): Promise<void> {
	const { workspace, userPath }: IConfigFixture = await configFixture(context);
	const catalog: ModelProfiles = await readModelProfiles(workspace, undefined, environment, userPath);
	const gateway: IEditableProviderDraft = {
		name: "Test Gateway", type: "openai-compatible", apiType: "chat-completions",
		baseURL: "https://custom.example.invalid/v1",
	};
	const draft: IEditableModelDraft = {
		id: "wire-id", name: "Display Model", toolCalling: true, contextWindow: 256_000,
	};
	await catalog.saveProvider("custom", gateway, { create: true, apiKey: "inline-fixture-key" });
	await catalog.saveModel("custom", "stable-alias", draft, { create: true });
	await catalog.saveModel("custom", "other-alias", { ...draft, id: "other-id" }, { create: true });
	await catalog.saveModel("custom", "stable-alias", { ...draft, name: "Edited Model" });
	await catalog.saveProvider("custom", { ...gateway, name: "Edited Gateway" });
	await assert.rejects(catalog.saveModel("custom", "primary", draft, { create: true }), /已存在/u);
	assert.equal(catalog.select("stable-alias").config?.apiKey, "inline-fixture-key");
	assert.equal(catalog.select("other-alias").config?.apiKey, "inline-fixture-key");
	assert.doesNotMatch(JSON.stringify(catalog.providerEntries()), /inline-fixture-key|NCA_TEST_PRIMARY_KEY/u);
	await catalog.saveProvider("custom", gateway, { apiKey: "" });
	await catalog.saveDefault("stable-alias");
	const pending: IModelSelection = catalog.select("stable-alias");
	assert.equal(pending.selectable, true);
	assert.equal(pending.config, undefined);
	assert.equal(pending.credentialState, "missing");
	assert.equal(catalog.select("other-alias").credentialState, "missing");
	await catalog.saveProvider("custom", gateway, { apiKey: "${NCA_TEST_PRIMARY_KEY}" });
	assert.equal(catalog.select("stable-alias").config?.apiKey, "fake-primary");
	assert.equal(catalog.select("other-alias").config?.apiKey, "fake-primary");
	assert.doesNotMatch(JSON.stringify(catalog.providerEntries()), /fake-primary|NCA_TEST_PRIMARY_KEY/u);
}

void test("profile 依次选择会话、参数、环境、Git 项目和用户默认", profilePrecedence);
void test("profile 无效时显示来源并排除凭据，项目仅可引用 defaultProfile", invalidProfile);
void test("Chat Completions 按 profile 切换地址、凭据和推理参数", useProfileGateways);
void test("settings.json 并发保存设置时保留模型、搜索开关和窗口尺寸", saveUserSettings);
void test("同一 provider 的模型共用 API Key，编辑与清空后目录保持脱敏", editModelsWithoutLeakingKeys);
