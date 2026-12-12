import { realpathSync } from "node:fs";
import { registerHooks, type ResolveFnOutput, type ResolveHookContext, type ResolveHookSync } from "node:module";
import { isAbsolute, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root: string = realpathSync(process.cwd());

/**
 * Windows 受限工作区无法派生 esbuild，只在项目自身源码内补齐 Node 原生 TS 的相对导入映射
 * @param url 本地模块的 file URL
 */
function projectSource(url: string): boolean {
	const local: string = relative(root, fileURLToPath(url));
	return !isAbsolute(local) && local !== ".." && !local.startsWith(".." + sep) &&
		!local.toLowerCase().split(sep).includes("node_modules");
}

/**
 * Nano 的 NodeNext 模块以 .js 书写相对导入，源码检查优先解析同名 .ts
 * @param specifier 被测文件中的原始 import
 * @param context Node 提供的父模块和条件
 * @param next 未命中时继续走 Node 的原始解析器
 */
function resolve(
	specifier: string, context: ResolveHookContext, next: Parameters<ResolveHookSync>[2],
): ResolveFnOutput {
	const parent: string | undefined = context.parentURL;
	if (parent?.startsWith("file:") === true && /\.[cm]?ts$/u.test(parent) && /^\.\.?\//u.test(specifier) &&
		/\.[cm]?js$/u.test(specifier) && projectSource(parent)) {
		const target: URL = new URL(specifier.replace(/js$/u, "ts"), parent);
		if (projectSource(target.href)) {
			const file: string = fileURLToPath(target);
			try {
				if (relative(file, realpathSync(file)) === "") {
					return next(target.href, context);
				}
			} catch {
				// 真实 JavaScript 依赖仍由 Node 自行解析并报告错误
			}
		}
	}

	return next(specifier, context);
}

registerHooks({ resolve });
