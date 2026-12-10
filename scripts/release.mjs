if (process.platform === "win32") {
	await import("./release-windows.mjs");
} else if (process.platform === "linux") {
	await import("./release-linux.mjs");
} else {
	throw new Error("pnpm release 支持 Windows x64 和 Linux x64。");
}
