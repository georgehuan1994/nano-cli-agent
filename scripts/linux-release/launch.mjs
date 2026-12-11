import { fileURLToPath } from "node:url";

const cli = new URL("./node_modules/nano-cli-agent/dist/cli.js", import.meta.url);

process.argv[1] = fileURLToPath(cli);
await import(cli.href);
