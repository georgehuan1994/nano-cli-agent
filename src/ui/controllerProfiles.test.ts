import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { type ModelProfiles, readModelProfiles } from "../agent/profiles.js";
import { SessionStore } from "../agent/sessions/store.js";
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
	const userPath: string = join(base, "config.json");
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
		defaultProfile: "primary",
		profiles: {
			primary: {
				baseURL: "https://primary.example.invalid/v1", modelName: "primary", apiKeyEnv: "NCA_CONTROLLER_PRIMARY",
				contextWindow: 128_000, capabilities: { toolCalling: true },
			},
			secondary: {
				baseURL: "https://secondary.example.invalid/v1", modelName: "secondary", apiKeyEnv: "NCA_CONTROLLER_SECONDARY",
				contextWindow: 32_000, capabilities: { toolCalling: true },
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
	const catalog: ModelProfiles = await readModelProfiles({ executionRoot: workspace }, undefined, {
		NCA_CONTROLLER_PRIMARY: "fake-primary-key", NCA_CONTROLLER_SECONDARY: "fake-secondary-key",
	}, userPath);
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

		await controller.submit("/model secondary");
		assert.equal(controller.snapshot().model, "primary");
		await controller.submit("/settings");
		const settings: string = JSON.stringify(controller.snapshot().choice);
		assert.match(settings, /primary/u);
		assert.match(settings, /secondary/u);
		assert.doesNotMatch(settings, /fake-(?:primary|secondary)-key/u);
		assert.ok(releaseRequest);
		releaseRequest();
		await active;

		assert.equal(controller.snapshot().model, "secondary");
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
		await restored.submit("接着处理");
		await restored.submit("/model");
		const picker: ReturnType<TerminalController["snapshot"]>["choice"] = restored.snapshot().choice;
		assert.ok(picker !== undefined);
		const useDefault: number = picker.options.indexOf("使用启动配置");
		assert.notEqual(useDefault, -1);
		await restored.choose(picker.id, useDefault);
		assert.equal(restored.snapshot().model, "primary");
		await restored.submit("/new");
		assert.equal(restored.snapshot().model, "primary");
		await restored.submit(`/resume ${id}`);
		assert.equal(restored.snapshot().model, "primary");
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
}

void test("/model 切换保留当前工具轮网关，resume 用新 profile 和原工具历史", keepCurrentTurnModel);
