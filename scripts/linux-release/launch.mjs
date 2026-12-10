import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

const configHome = process.env.XDG_CONFIG_HOME;
const config = join(configHome && isAbsolute(configHome) ? configHome : join(homedir(), ".config"),
	"nano-cli-agent", ".env");
const cli = new URL("./node_modules/nano-cli-agent/dist/cli.js", import.meta.url);

// 只从用户配置目录读取 dotenv，调用目录由 nca 原样继承
process.env.DOTENV_CONFIG_PATH = config;
if (!existsSync(config)) {
	process.env.DOTENV_CONFIG_QUIET = "true";
}
delete process.env.DOTENV_CONFIG_OVERRIDE;
process.argv[1] = fileURLToPath(cli);
await import(cli.href);
