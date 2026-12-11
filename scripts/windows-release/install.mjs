import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync,
	writeFileSync,
} from "node:fs";
import { userInfo } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const updatePathCommand = String.raw`
$ErrorActionPreference = 'Stop'
$bin = $env:NANO_NCA_BIN
$environment = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')
try {
    $current = [string]$environment.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
    foreach ($entry in $current.Split(';')) {
        $expanded = [Environment]::ExpandEnvironmentVariables($entry.Trim().Trim('"')).TrimEnd([char[]]'\/')
        if ($expanded -ieq $bin) { return }
    }
    $kind = if ($environment.GetValueNames() -contains 'Path') {
        $environment.GetValueKind('Path')
    } else {
        [Microsoft.Win32.RegistryValueKind]::ExpandString
    }
    $separator = if ($current -eq '' -or $current.EndsWith(';')) { '' } else { ';' }
    $environment.SetValue('Path', $current + $separator + $bin, $kind)
} finally {
    $environment.Dispose()
}

try {
    Add-Type -Namespace NanoCliAgent -Name WindowsEnvironment -MemberDefinition @'
[DllImport("user32.dll", CharSet = CharSet.Unicode)]
public static extern IntPtr SendMessageTimeout(IntPtr window, uint message, UIntPtr wParam, string setting, uint flags, uint timeout, out UIntPtr result);
'@
    $result = [UIntPtr]::Zero
    [void][NanoCliAgent.WindowsEnvironment]::SendMessageTimeout(
        [IntPtr]0xffff, 0x001A, [UIntPtr]::Zero, 'Environment', 2, 250, [ref]$result
    )
} catch {
    Write-Warning 'User PATH saved. Start a new terminal to refresh it.'
}
`;

/**
 * 向当前用户的 PATH 添加命令目录，保留既有内容和注册表值类型
 * @param bin 放置 nca 命令的绝对目录
 */
function registerUserPath(bin) {
	const windows = process.env.SystemRoot ?? "C:\\Windows";
	const powerShell = join(windows, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
	const result = spawnSync(powerShell, ["-NoProfile", "-NonInteractive", "-Command", updatePathCommand], {
		env: { ...process.env, NANO_NCA_BIN: bin }, stdio: "inherit", windowsHide: true,
	});
	if (result.error !== undefined || result.status !== 0) {
		throw new Error("无法更新当前用户的 PATH", { cause: result.error });
	}
}

/**
 * 先完整写入同一目录中的临时文件，再一次性替换目标
 * @param destination 要替换的命令文件或版本指针
 * @param contents 要保存的完整字节
 */
function replaceFile(destination, contents) {
	const temporary = `${destination}.${randomUUID()}.tmp`;
	writeFileSync(temporary, contents, { flag: "wx" });
	try {
		renameSync(temporary, destination);
	} catch (error) {
		rmSync(temporary, { force: true });
		throw error;
	}
}

/**
 * 准备独立的目录，核对它没有通过目录联接跳到其他位置
 * @param directory 预定的绝对目录路径
 */
function prepareDirectory(directory) {
	mkdirSync(directory, { recursive: true });
	const actual = realpathSync.native(directory);
	if (relative(directory, actual) !== "") {
		throw new Error(`安装路径必须是真实目录 ${directory}`);
	}

	return actual;
}

/**
 * 清理此前随包安装的 agi 命令，保留用户自定义文件
 * @param bin 当前安装的命令目录
 */
function removeLegacyShim(bin) {
	const legacyShim = join(bin, "agi.cmd");
	try {
		if (!lstatSync(legacyShim, { throwIfNoEntry: false })?.isFile()) {
			return;
		}

		// 以 LF 计算旧版发布模板的 SHA-256，兼容解压后被转换为 CRLF 的脚本
		const script = readFileSync(legacyShim, "utf8").replaceAll("\r\n", "\n");
		const legacyDigest = "55ce9bd2218109e41f8b07736459bde9726a5f728dcc6c0be499e304f8881bed";
		if (createHash("sha256").update(script).digest("hex") === legacyDigest) {
			unlinkSync(legacyShim);
		}
	} catch (error) {
		if (error?.code !== "ENOENT") {
			console.warn(`旧版 agi.cmd 清理失败 ${legacyShim}，新命令 nca 已可使用`);
		}
	}
}

/**
 * 将完整发布包安装到新版本目录，并将 nca 切换到已验证的副本
 * @param bundle 发布包解压后的根目录
 * @param root 当前用户的独立安装目录
 * @param updatePath 注册命令目录的函数
 */
export async function install(bundle, root, updatePath = registerUserPath) {
	const app = join(bundle, "app");
	for (const file of [
		"node.exe", "launch.mjs", "node_modules/nano-cli-agent/dist/cli.js",
		"node_modules/nano-cli-agent/dist/installUserSettings.js",
	]) {
		if (!lstatSync(join(app, file), { throwIfNoEntry: false })?.isFile()) {
			throw new Error(`发布包缺少文件 ${file}，请先解压完整发布包`);
		}
	}

	const command = readFileSync(join(bundle, "nca.cmd"));
	prepareDirectory(root);
	const bin = prepareDirectory(join(root, "bin"));
	const versions = prepareDirectory(join(root, "versions"));
	const version = mkdtempSync(join(versions, "install-"));
	let activated = false;
	try {
		cpSync(app, version, { recursive: true });
		const result = spawnSync(join(version, "node.exe"), [join(version, "launch.mjs"), "--inline", "--help"], {
			cwd: version, stdio: "pipe", windowsHide: true,
		});
		if (result.error !== undefined || result.status !== 0) {
			throw new Error("无法启动安装候选版本，请检查系统和发布包。", { cause: result.error });
		}

		const helper = join(version, "node_modules", "nano-cli-agent", "dist", "installUserSettings.js");
		const { installUserSettings } = await import(pathToFileURL(helper).href);
		/** 配置提交后切换版本，锁内的激活失败会触发配置回滚 */
		function activate() {
			updatePath(bin);
			const shim = join(bin, "nca.cmd");
			if (!existsSync(shim) || !readFileSync(shim).equals(command)) {
				replaceFile(shim, command);
			}

			// 旧会话可能仍持有 Node 和原生 DLL，保留已安装的旧版本
			replaceFile(join(root, "current.txt"), `${basename(version)}\r\n`);
			activated = true;
		}

		await installUserSettings(join(dirname(root), "settings.json"), activate);
	} catch (error) {
		if (!activated) {
			const actual = realpathSync.native(version);
			if (relative(versions, actual) === basename(version)) {
				rmSync(actual, { recursive: true, force: true, maxRetries: 3 });
			}
		}

		throw error;
	}

	// 新入口生效后再清理旧入口，清理异常不会回滚已经启用的版本
	removeLegacyShim(bin);
	return version;
}

/** 安装当前发布包并说明调用方式 */
async function main() {
	if (process.platform !== "win32" || process.arch !== "x64") {
		throw new Error("Nano CLI Agent 安装包需要 Windows x64");
	}

	const bundle = fileURLToPath(new URL("./", import.meta.url));
	const profile = realpathSync.native(userInfo().homedir);
	const root = join(profile, ".nano-cli-agent", "install");
	await install(bundle, root);
	console.log(`Nano CLI Agent 已安装到 ${root}`);
	console.log("打开新终端，在目标目录输入 nca");
}

const entry = process.argv[1];
if (entry !== undefined && existsSync(entry) && relative(realpathSync.native(entry), fileURLToPath(import.meta.url)) === "") {
	try {
		await main();
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	}
}
