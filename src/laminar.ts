import type * as laminarSdk from "@lmnr-ai/lmnr";

export type TLaminarConfig = Required<Pick<laminarSdk.LaminarInitializeProps, "projectApiKey" | "instrumentModules">>;

export function readLaminarConfig(env: NodeJS.ProcessEnv): TLaminarConfig | undefined {
	const { LMNR_PROJECT_API_KEY: rawProjectApiKey }: NodeJS.ProcessEnv = env;
	const projectApiKey: string = rawProjectApiKey?.trim() ?? "";
	return projectApiKey === "" ? undefined : { projectApiKey, instrumentModules: {} };
}

export async function initializeLaminar(config: TLaminarConfig | undefined): Promise<void> {
	if (config === undefined) {
		return;
	}

	const { Laminar }: typeof laminarSdk = await import("@lmnr-ai/lmnr");
	Laminar.initialize(config);
}

/**
 * 关联本轮追踪，避免 SDK 把工具结果或异常原文附到 span
 * @param sessionId 同一次交互启动的会话编号
 * @param run 当前用户轮次的实际处理函数
 */
export async function traceTurn<TResult>(sessionId: string, run: () => Promise<TResult>): Promise<TResult> {
	const { Laminar, observe }: typeof laminarSdk = await import("@lmnr-ai/lmnr");
	if (!Laminar.initialized()) {
		return run();
	}

	type TOutcome = {
		/** 完整结果只交还给本地会话 */
		value: TResult;
	} | {
		/** 由调用方处理的未脱敏异常 */
		error: unknown;
	};
	/** 在追踪范围内仅记录失败状态，离开该范围后再抛异常 */
	async function captureOutcome(): Promise<TOutcome> {
		try {
			return { value: await run() };
		} catch (error) {
			Laminar.setSpanAttributes({ "nano.turn.outcome": "failed" });
			return { error };
		}
	}

	const outcome: TOutcome = await observe({
		name: "nano-cli-agent.turn", sessionId, ignoreInput: true, ignoreOutput: true,
	}, captureOutcome);
	if ("error" in outcome) {
		throw outcome.error;
	}

	return outcome.value;
}

/** 在交互或评估结束时发送尚未导出的追踪 */
export async function shutdownLaminar(): Promise<void> {
	const { Laminar }: typeof laminarSdk = await import("@lmnr-ai/lmnr");
	if (Laminar.initialized()) {
		await Laminar.shutdown();
	}
}
