import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { generateText, type GenerateTextResult, type ToolSet } from "ai";

import { createOpenAIModel } from "./config.js";
import { localChildEnvironment } from "./localEnvironment.js";
import { type IModelSelection, type ModelProfiles, readModelProfiles } from "./profiles.js";
import type { ISessionWorkspace } from "./sessions/workspace.js";

const environment: NodeJS.ProcessEnv = {
	OPENAI_BASE_URL: "https://legacy.example.invalid/v1", OPENAI_MODEL: "legacy", OPENAI_API_KEY: "fake-legacy",
	NCA_TEST_PRIMARY_KEY: "fake-primary", NCA_TEST_SECONDARY_KEY: "fake-secondary",
	DEEPSEEK_SEARCH_API_KEY: "fake-search",
};

const profile = {
	baseURL: "https://primary.example.invalid/v1/chat/completions/", modelName: "primary",
	apiKeyEnv: "NCA_TEST_PRIMARY_KEY",
	contextWindow: 128_000, reasoningEffort: "high", capabilities: { toolCalling: true },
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
	await mkdir(executionRoot, { recursive: true });
	const userPath: string = join(root, "config.json");
	const projectPath: string = join(project, ".nca.json");
	await writeFile(userPath, JSON.stringify({
		defaultProfile: "primary",
		profiles: {
			primary: profile,
			secondary: {
				...profile, contextWindow: 32_000, modelName: "secondary", apiKeyEnv: "NCA_TEST_SECONDARY_KEY",
				baseURL: "https://secondary.example.invalid/v1", capabilities: { toolCalling: true, reasoningEffort: false },
			},
		},
	}));
	await writeFile(projectPath, JSON.stringify({ defaultProfile: "secondary" }));
	return { workspace: { executionRoot, gitRoot: project }, userPath, projectPath };
}

/**
 * 核对各层选择顺序和老版配置的启动回退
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
	assert.equal(catalog.resolve("primary").apiKeyEnv, "NCA_TEST_PRIMARY_KEY");
	assert.deepEqual(catalog.list(), ["primary", "secondary"]);
	assert.equal(catalog.hasSearch, true);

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
	const legacy: ModelProfiles = await readModelProfiles(workspace, undefined, environment, userPath);
	assert.equal(legacy.resolve().source, "dotenv");
	assert.equal(legacy.resolve().config?.modelName, "legacy");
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

	await writeFile(userPath, JSON.stringify({ profiles: {
		badEffort: { ...profile, reasoningEffort: "unknown" },
		badEndpoint: { ...profile, baseURL: "https://name:fake-embedded-key@gateway.example.invalid/v1" },
		unknownCredential: { ...profile, apiKeyEnv: "NCA_TEST_MISSING_KEY" },
		badToolCapability: { ...profile, capabilities: { toolCalling: false } },
	} }));
	const catalog: ModelProfiles = await readModelProfiles(workspace, undefined, environment, userPath);
	assert.match(catalog.select("badEffort").error ?? "", /reasoningEffort/u);
	const badEndpoint: IModelSelection = catalog.select("badEndpoint");
	assert.match(badEndpoint.error ?? "", /baseURL/u);
	assert.doesNotMatch(badEndpoint.error ?? "", /fake-embedded-key/u);
	assert.match(catalog.select("unknownCredential").error ?? "", /NCA_TEST_MISSING_KEY/u);
	assert.match(catalog.select("badToolCapability").error ?? "", /工具调用/u);

	await writeFile(projectPath, JSON.stringify({ defaultProfile: "unknownCredential", baseURL: "ignored" }));
	const invalidProject: ModelProfiles = await readModelProfiles(workspace, undefined, environment, userPath);
	assert.equal(invalidProject.resolve().source, "project");
	assert.match(invalidProject.resolve().error ?? "", /\.nca\.json/u);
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

void test("profile 依次选择会话、参数、环境、Git 项目、用户和 dotenv", profilePrecedence);
void test("profile 无效时显示来源并排除凭据，项目仅可引用 defaultProfile", invalidProfile);
void test("Chat Completions 按 profile 切换地址、凭据和推理参数", useProfileGateways);
