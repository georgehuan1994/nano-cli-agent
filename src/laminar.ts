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

export async function shutdownLaminar(): Promise<void> {
	const { Laminar }: typeof laminarSdk = await import("@lmnr-ai/lmnr");
	if (Laminar.initialized()) {
		await Laminar.shutdown();
	}
}
