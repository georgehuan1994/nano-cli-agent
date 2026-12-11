import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { type IModelSelection, type ModelProfiles, readModelProfiles } from "../agent/profiles.js";
import { SessionStore } from "../agent/sessions/store.js";
import { SETTINGS_SCHEMA_VERSION } from "../settings.js";
import { TerminalController } from "./controller.js";

interface IGatewayRequest {
	/** 本次选择的网关地址 */
	readonly url: string;
	/** 该网关收到的 Chat Completions JSON 请求 */
	readonly body: string;
}

/**
 * 构造本地 Chat Completions 单步流，模拟正常回复或本地工具调用
 * @param model 当前步骤正在访问的模型
 * @param delta 该步骤返回的文本或工具调用
 * @param reason 该步骤结束的原因
 */
function completion(model: string, delta: object, reason: "stop" | "tool_calls"): Response {
	const chunk: object = {
		id: `response-${model}`, model, created: 1,
		choices: [{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: reason }],
	};
	return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
		headers: { "Content-Type": "text/event-stream" },
	});
}

/**
 * 获取一次模型请求的网关地址
 * @param request 已捕获的网关请求
 */
function readUrl(request: IGatewayRequest): string {
	return request.url;
}

/**
 * 验证当前模型工具续步保持原网关，后继轮使用已持久化的新 profile
 * @param context 拦截所有模型请求并清理临时会话
 */
async function keepCurrentTurnModel(context: TestContext): Promise<void> {
	const base: string = await realpath(await mkdtemp(join(tmpdir(), "nca-controller-profile-")));
	const workspace: string = join(base, "workspace");
	const userPath: string = join(base, "settings.json");
	const state: string = join(base, "state");
	const store: SessionStore = new SessionStore(state);
	const requests: IGatewayRequest[] = [];
	let releaseRequest: (() => void) | undefined;
	/**
	 * 保存允许第一个网关继续响应的同步点
	 * @param resumeFirst 使第一轮的工具调用开始的通知
	 */
	function holdFirstRequest(resumeFirst: () => void): void {
		releaseRequest = resumeFirst;
	}

	const gate: Promise<void> = new Promise(holdFirstRequest);
	const config = {
		schemaVersion: SETTINGS_SCHEMA_VERSION,
		defaultProfile: "primary",
		providers: {
			primary: {
				name: "Primary", type: "openai-compatible", apiType: "chat-completions",
				baseURL: "https://primary.example.invalid/v1", apiKey: "fake-primary-key",
				models: { primary: { id: "primary", name: "Primary model", contextWindow: 128_000,
					toolCalling: true } },
			},
			secondary: {
				name: "Secondary", type: "openai-compatible", apiType: "chat-completions",
				baseURL: "https://secondary.example.invalid/v1", apiKey: "fake-secondary-key",
				models: { secondary: { id: "secondary", name: "Secondary model", contextWindow: 32_000,
					toolCalling: true, reasoningEfforts: ["low", "high"], reasoningEffort: "low" } },
			},
		},
	} satisfies Readonly<Record<string, unknown>>;
	/** 清理夹具独占的临时目录 */
	async function removeFixture(): Promise<void> {
		await rm(base, { recursive: true, force: true });
	}

	context.after(removeFixture);
	await mkdir(workspace);
	await writeFile(userPath, JSON.stringify(config));
	const catalog: ModelProfiles = await readModelProfiles({ executionRoot: workspace }, undefined, {}, userPath);
	assert.equal(catalog.resolve().config?.modelName, "primary", catalog.resolve().error);
	const controller: TerminalController = new TerminalController(catalog, workspace, "workspace", undefined, store);
	/**
	 * 暂停第一步，接着返回工具结果续步及后续轮次需要的回复
	 * @param input SDK 请求的目标地址
	 * @param init SDK 请求的参数和序列化消息
	 */
	async function gateway(input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> {
		const request: Request = new Request(input, init);
		requests.push({ url: request.url, body: await request.text() });
		if (requests.length === 1) {
			await gate;
			return completion("primary", { tool_calls: [{
				index: 0, id: "test-clock", type: "function",
				function: { name: "getCurrentDateTime", arguments: "{}" },
			}] }, "tool_calls");
		}

		return requests.length === 2 ? completion("primary", { content: "首轮完成" }, "stop")
			: completion("secondary", { content: "恢复后完成" }, "stop");
	}

	context.mock.method(globalThis, "fetch", gateway);
	await controller.initialize();
	const active: Promise<void> = controller.submit("先读时间");
	let id: string | undefined;
	try {
		const signal: AbortSignal = AbortSignal.timeout(3_000);
		while (requests.length === 0) {
			await delay(5, undefined, { signal });
		}

		await controller.submit("/model");
		const picker: ReturnType<TerminalController["snapshot"]>["choice"] = controller.snapshot().choice;
		assert.ok(picker);
		assert.equal(picker.menu?.filterable, true);
		assert.match(picker.menu.items?.[0]?.value ?? "", /Primary · 下一轮/u);
		await controller.choose(picker.id, picker.options.indexOf("Secondary model"));
		const effort: ReturnType<TerminalController["snapshot"]>["choice"] = controller.snapshot().choice;
		assert.ok(effort);
		assert.deepEqual(effort.options, ["使用模型配置", "low", "high"]);
		await controller.choose(effort.id, effort.options.indexOf("high"));
		const scope: ReturnType<TerminalController["snapshot"]>["choice"] = controller.snapshot().choice;
		assert.ok(scope);
		assert.deepEqual(scope.options, ["仅此会话", "此会话和用户默认"]);
		await controller.choose(scope.id, scope.options.indexOf("仅此会话"));
		assert.equal(controller.snapshot().model, "primary");
		await controller.submit("/settings");
		const settings: string = JSON.stringify(controller.snapshot().choice);
		assert.match(settings, /Primary model/u);
		assert.match(settings, /Secondary model · high/u);
		assert.doesNotMatch(settings, /fake-(?:primary|secondary)-key/u);
		assert.ok(releaseRequest);
		releaseRequest();
		await active;

		assert.equal(controller.snapshot().model, "secondary");
		assert.equal(controller.snapshot().reasoningEffort, "high");
		assert.equal(controller.snapshot().contextWindow, 32_000);
		id = controller.snapshot().sessionId;
		assert.ok(id !== undefined);
	} finally {
		releaseRequest?.();
		await active;
		await controller.close();
	}

	const restored: TerminalController = new TerminalController(catalog, workspace, "workspace", undefined, store);
	try {
		await restored.initialize({ id });
		assert.equal(restored.snapshot().model, "secondary");
		assert.equal(restored.snapshot().reasoningEffort, "high");
		await restored.submit("接着处理");
		await restored.submit("/model");
		const picker: ReturnType<TerminalController["snapshot"]>["choice"] = restored.snapshot().choice;
		assert.ok(picker !== undefined);
		const useDefault: number = picker.options.indexOf("使用启动配置");
		assert.notEqual(useDefault, -1);
		await restored.choose(picker.id, useDefault);
		assert.equal(restored.snapshot().model, "primary");
		assert.equal(restored.snapshot().reasoningEffort, undefined);
		await restored.submit("/new");
		assert.equal(restored.snapshot().model, "primary");
		await restored.submit(`/resume ${id}`);
		assert.equal(restored.snapshot().model, "primary");
		await restored.submit("/model");
		const defaultPicker: ReturnType<TerminalController["snapshot"]>["choice"] = restored.snapshot().choice;
		assert.ok(defaultPicker);
		await restored.choose(defaultPicker.id, defaultPicker.options.indexOf("Secondary model"));
		const defaultEffort: ReturnType<TerminalController["snapshot"]>["choice"] = restored.snapshot().choice;
		assert.ok(defaultEffort);
		await restored.choose(defaultEffort.id, defaultEffort.options.indexOf("high"));
		const defaultScope: ReturnType<TerminalController["snapshot"]>["choice"] = restored.snapshot().choice;
		assert.ok(defaultScope);
		await restored.choose(defaultScope.id, defaultScope.options.indexOf("此会话和用户默认"));
		assert.equal(restored.snapshot().reasoningEffort, "high");
		await restored.submit("/new");
		assert.equal(restored.snapshot().model, "secondary");
		assert.equal(restored.snapshot().reasoningEffort, "high");
	} finally {
		await restored.close();
	}

	assert.deepEqual(requests.map(readUrl), [
		"https://primary.example.invalid/v1/chat/completions", "https://primary.example.invalid/v1/chat/completions",
		"https://secondary.example.invalid/v1/chat/completions",
	]);
	const saved: string = requests[2]?.body ?? "";
	assert.match(saved, /首轮完成/u);
	assert.match(saved, /"role":"tool","tool_call_id":"test-clock"/u);
	assert.match(saved, /"reasoning_effort":"high"/u);
}

/**
 * 确认当前设置面板中的菜单标签，必要时输入编辑值
 * @param controller 持有当前可见选择的控制器
 * @param label 当前菜单的确定操作标签
 * @param answer 要交给单字段编辑器的值
 */
async function chooseSetting(controller: TerminalController, label: string, answer?: string): Promise<void> {
	const choice: ReturnType<TerminalController["snapshot"]>["choice"] = controller.snapshot().choice;
	assert.ok(choice);
	const index: number = choice.options.indexOf(label);
	assert.notEqual(index, -1, `${choice.title} 找不到 ${label}`);
	await controller.choose(choice.id, index, answer);
}

/**
 * 在当前网关新增模型并可选地设置输出上限
 * @param controller 持有当前网关页面的控制器
 * @param profile CLI 选择时使用的标识
 * @param name 模型列表中的显示名称
 * @param wireId API 请求发送的模型标识
 * @param outputLimit 输出 token 上限，省略时保持默认
 */
async function addCatalogModel(
	controller: TerminalController, profile: string, name: string, wireId: string, outputLimit?: string,
): Promise<void> {
	await chooseSetting(controller, "新增模型");
	await chooseSetting(controller, "Profile ID");
	await chooseSetting(controller, "确认字段", profile);
	await chooseSetting(controller, "模型名称");
	await chooseSetting(controller, "确认字段", name);
	await chooseSetting(controller, "API 模型 ID");
	await chooseSetting(controller, "确认字段", wireId);
	if (outputLimit !== undefined) {
		await chooseSetting(controller, "输出 token 上限");
		await chooseSetting(controller, "确认字段", outputLimit);
	}

	await chooseSetting(controller, "保存模型");
	assert.match(controller.snapshot().choice?.menu?.notice ?? "", /已保存模型/u);
}

/**
 * 验证同一网关的模型共享凭据，缺少密钥仍可选择模型并安全替换密钥
 * @param context 用于模拟网关并隔离设置文件
 */
async function manageGatewayCredential(context: TestContext): Promise<void> {
	const base: string = await realpath(await mkdtemp(join(tmpdir(), "nca-catalog-settings-")));
	const userPath: string = join(base, "settings.json");
	const envVariable: string = "NCA_CONTROLLER_GATEWAY_KEY";
	const envReference: string = `\${${envVariable}}`;
	const secret: string = "fixture-gateway-key";
	const invalidSecret: string = `${envReference}/suffix-not-part-of-key`;
	const profiles: ModelProfiles = await readModelProfiles({ executionRoot: base }, undefined, {
		[envVariable]: secret,
	}, userPath);
	const controller: TerminalController = new TerminalController(profiles, base);
	/** 清理夹具设置和控制器 */
	async function removeFixture(): Promise<void> {
		await controller.close();
		await rm(base, { recursive: true, force: true });
	}

	/** 无密钥时不应调用模型网关 */
	function unexpectedCall(): Promise<Response> {
		assert.fail("缺少 API Key 时仍然调用了模型网关");
	}

	context.after(removeFixture);
	context.mock.method(globalThis, "fetch", unexpectedCall);
	await controller.submit("/settings");
	await chooseSetting(controller, "提供商与模型");
	await chooseSetting(controller, "新增网关");
	await chooseSetting(controller, "网关 ID");
	await chooseSetting(controller, "确认字段", "test-gateway");
	await chooseSetting(controller, "网关名称");
	await chooseSetting(controller, "确认字段", "Test gateway");
	await chooseSetting(controller, "网关地址");
	await chooseSetting(controller, "确认字段", "https://gateway.example.invalid/v1");
	await chooseSetting(controller, "保存网关");
	await addCatalogModel(controller, "test-model", "Test model", "test-wire-id", "4096");
	await addCatalogModel(controller, "sibling-model", "Sibling model", "sibling-wire-id");
	await controller.submit("/model");
	assert.match(JSON.stringify(controller.snapshot().choice), /需配置网关 API Key/u);
	await chooseSetting(controller, "Test model");
	await chooseSetting(controller, "此会话和用户默认");
	assert.equal(controller.snapshot().model, "test-wire-id");
	assert.equal(profiles.resolve().name, "test-model");
	assert.match(controller.snapshot().modelError ?? "", /Test gateway › 编辑网关 中配置 API Key/u);
	await controller.submit("等待填写密钥的草稿");
	assert.deepEqual(controller.snapshot().messages, []);

	await controller.submit("/settings");
	await chooseSetting(controller, "提供商与模型");
	await chooseSetting(controller, "Test gateway");
	await chooseSetting(controller, "Test model");
	const modelForm: ReturnType<TerminalController["snapshot"]>["choice"] = controller.snapshot().choice;
	assert.ok(modelForm);
	assert.equal(modelForm.options.includes("Profile ID"), false);
	assert.equal(modelForm.options.includes("API Key"), false);
	controller.dismissChoice(modelForm.id);
	await chooseSetting(controller, "编辑网关");
	await chooseSetting(controller, "API Key");
	await chooseSetting(controller, "输入或替换 API Key");
	assert.equal(controller.snapshot().choice?.menu?.secretInput, true);
	await chooseSetting(controller, "确认输入", invalidSecret);
	await chooseSetting(controller, "保存网关");
	assert.match(controller.snapshot().choice?.menu?.notice ?? "", /格式无效/u);
	assert.doesNotMatch(JSON.stringify(controller.snapshot()), /suffix-not-part-of-key/u);
	await chooseSetting(controller, "API Key");
	await chooseSetting(controller, "输入或替换 API Key");
	await chooseSetting(controller, "确认输入", envReference);
	await chooseSetting(controller, "保存网关");
	assert.equal(controller.snapshot().modelError, undefined);
	assert.equal(profiles.resolve().config?.apiKey, secret);
	assert.equal(profiles.resolve().config?.maxOutputTokens, 4096);
	const sibling: IModelSelection["config"] = profiles.select("sibling-model").config;
	assert.equal(sibling?.apiKey, secret);
	assert.equal(sibling.modelName, "sibling-wire-id");
	const saved: string = await readFile(userPath, "utf8");
	assert.ok(saved.includes(envReference));
	assert.equal(saved.match(/"apiKey":/gu)?.length, 1);
	assert.ok(!JSON.stringify(controller.snapshot()).includes(secret));

	await chooseSetting(controller, "编辑网关");
	await chooseSetting(controller, "API Key");
	await chooseSetting(controller, "清空 API Key");
	await chooseSetting(controller, "保存网关");
	assert.equal(profiles.resolve().credentialState, "missing");
	assert.equal(profiles.select("sibling-model").credentialState, "missing");
	assert.equal(controller.snapshot().model, "test-wire-id");
}

void test("/model 切换保留当前工具轮网关，resume 保留新模型、推理档位与原工具历史", keepCurrentTurnModel);
void test("设置按网关替换和清空 API Key，同时保留同一网关的模型配置", manageGatewayCredential);
