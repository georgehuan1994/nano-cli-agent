import { projectRuntime } from "./release-common.mjs";

const installAfterBuild = process.argv[2] === "--install";

if (process.platform !== "win32" && process.platform !== "linux") {
	throw new Error("pnpm release 和 pnpm build:install 支持 Windows x64 和 Linux x64");
}

// 一键安装由启动 pnpm 的 Node 驱动，构建和随包运行仍使用项目固定的 Node
const runtime = installAfterBuild ? projectRuntime() : { executable: process.execPath, version: process.versions.node };
const { buildRelease } = process.platform === "win32"
	? await import("./release-windows.mjs")
	: await import("./release-linux.mjs");
buildRelease(runtime, installAfterBuild);
