import { registerHooks } from "node:module";

const directory = new URL("../", import.meta.url).href;

/**
 * 将受信任 worker 的 ESM 相对导入映射到工作树中的 TypeScript 源文件
 * @param specifier 要加载的模块标识
 * @param context Node 传入的解析上下文
 * @param nextResolve Node 的下一个解析处理器
 */
function resolveSource(specifier, context, nextResolve) {
	if (context.parentURL?.startsWith(directory) && specifier.startsWith(".") && specifier.endsWith(".js")) {
		return nextResolve(`${specifier.slice(0, -3)}.ts`, context);
	}

	return nextResolve(specifier, context);
}

// Node 26 直接剥离类型，受限 worker 无需额外启动 esbuild 及其管道
registerHooks({ resolve: resolveSource });
await import("./patchWorker.ts");
