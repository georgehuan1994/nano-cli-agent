import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** 使用 Windows 自带的 .NET Framework 编译器生成 x64 进程监督器 */
function buildLauncher() {
	if (process.platform !== "win32" || process.arch !== "x64") {
		return;
	}

	const windows = process.env.SystemRoot;
	if (windows === undefined) {
		throw new Error("构建 Windows 启动器需要 SystemRoot。");
	}

	const compiler = join(windows, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
	const source = fileURLToPath(new URL("../native/windows/launcher.cs", import.meta.url));
	const output = fileURLToPath(new URL("../dist/native/", import.meta.url));
	mkdirSync(output, { recursive: true });
	const result = spawnSync(compiler, [
		"/nologo", "/utf8output", "/target:exe", "/platform:x64", "/optimize+",
		"/reference:System.Web.Extensions.dll",
		`/out:${join(output, "nano-windows-launcher.exe")}`, source,
	], { stdio: "inherit", windowsHide: true });
	if (result.error !== undefined || result.status !== 0) {
		throw new Error("无法构建 Windows x64 启动器。", { cause: result.error });
	}
}

buildLauncher();
