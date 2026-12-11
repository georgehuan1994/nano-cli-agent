import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { formatDoctorResult, runDoctor } from "./doctor.js";
import type { IOpenAIConfig } from "./types.js";

/**
 * 使用仓库外的临时工作区和回环网关核对网络与错误行为
 * @param context 管理会话目录和服务关闭的测试上下文
 */
async function diagnoseGateway(context: TestContext): Promise<void> {
	const workspaceRoot: string = await mkdtemp(join(tmpdir(), "nca-doctor-"));
	const stateDirectory: string = join(workspaceRoot, "state");
	const apiKey: string = "local-fixture-key";
	let requests: number = 0;
	let path: string | undefined;
	let authentication: string | undefined;
	/**
	 * 记录请求路径与认证，并返回一条包含假凭据的上游错误
	 * @param incoming 诊断发来的本地请求
	 * @param response 模拟网关输出
	 */
	function rejectGateway(incoming: IncomingMessage, response: ServerResponse): void {
		requests++;
		path = incoming.url;
		authentication = incoming.headers.authorization;
		response.writeHead(401);
		response.end(`example response body ${apiKey}`);
	}

	const server: Server = createServer(rejectGateway);
	/** 结束回环网关并清理测试文件 */
	async function cleanup(): Promise<void> {
		server.close();
		await rm(workspaceRoot, { recursive: true, force: true });
	}

	context.after(cleanup);
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address: string | AddressInfo | undefined = server.address() ?? undefined;
	assert.ok(address !== undefined && typeof address !== "string");
	const config: IOpenAIConfig = {
		baseURL: `http://127.0.0.1:${String(address.port)}/v1`, modelName: "test-model",
		apiKey, reasoningEffort: "medium",
	};
	const offline: Awaited<ReturnType<typeof runDoctor>> = await runDoctor({ workspaceRoot, stateDirectory, config });
	assert.equal(requests, 0);
	assert.match(formatDoctorResult(offline), /\[已跳过\] 网关连通性/u);
	await assert.rejects(stat(stateDirectory), { code: "ENOENT" });

	const online: Awaited<ReturnType<typeof runDoctor>> = await runDoctor({
		workspaceRoot, stateDirectory, config, checkGateway: true,
	});
	assert.equal(requests, 1);
	assert.equal(path, "/v1/chat/completions");
	assert.equal(authentication, `Bearer ${apiKey}`);
	assert.equal(online.ok, false);
	assert.match(formatDoctorResult(online), /\[故障\] 网关连通性 · HTTP 401/u);
	assert.doesNotMatch(formatDoctorResult(online), /example response body|local-fixture-key/u);
	await runDoctor({
		workspaceRoot, stateDirectory, config: { ...config, provider: "openai", apiType: "responses" }, checkGateway: true,
	});
	assert.equal(requests, 2);
	assert.equal(path, "/v1/responses");
	assert.equal(authentication, `Bearer ${apiKey}`);

	await writeFile(stateDirectory, "");
	const invalid: Awaited<ReturnType<typeof runDoctor>> = await runDoctor({
		workspaceRoot, stateDirectory, configError: "profile 配置不可用",
	});
	assert.equal(invalid.ok, false);
	assert.match(formatDoctorResult(invalid), /\[故障\] 会话目录 · .*不是目录/u);
	assert.match(formatDoctorResult(invalid), /\[故障\] 模型配置 · profile 配置不可用/u);
}

void test("doctor 默认离线，显式探测 Chat Completions 与 Responses 时仅展示 HTTP 状态", diagnoseGateway);
