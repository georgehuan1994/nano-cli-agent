import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";

import { pnpm, releaseEnvironment, repo, run } from "./release-common.mjs";

const allowUnavailable = process.argv.includes("--allow-unavailable");
const gatewayKey = "nano-linux-runtime-env-fixture";
const gatewayModel = "nano-linux-config-model";
const sandboxMarker = "nano-linux-workspace";
const terminalMarker = "nano-linux-terminal";

const commands = {
	"read fixture": { path: "fixture.txt" },
	"check workspace": {
		description: "验证 Linux 工作区",
		command: "printf 'written in workspace' > inside.txt && ! (printf 'unexpected' > ../outside.txt) "
			+ "&& ! (printf 'link escape' > outside-link) && test -z \"${OPENAI_API_KEY+x}\"",
	},
	"patch workspace": {
		patch: "*** Begin Patch\n*** Update File: inside.txt\n@@\n-written in workspace\n+patched in workspace\n*** End Patch",
	},
	"patch conflict": {
		patch: "*** Begin Patch\n*** Update File: inside.txt\n@@\n-incorrect text\n+must not change\n*** End Patch",
	},
	"check hard timeout": {
		description: "验证 Linux 硬超时",
		command: 'exec -a nano-linux-timeout-child /usr/bin/sleep 120',
		timeoutMs: 500,
	},
	"deny terminal": {
		description: "Linux PTY 审批夹具",
		command: "printf '%s-%s\\n' nano-linux terminal; IFS= read -r line; printf 'pty-echo:%s\\n' \"$line\";"
			+ " printf pty-size:; stty size | tr ' ' x; exec -a nano-linux-host-child /usr/bin/sleep 120",
		inputMode: "pty",
		yieldTimeMs: 0,
		hostReason: "验证宿主交互终端",
	},
};
commands["run terminal"] = commands["deny terminal"];

/**
 * 等待真实终端输出或系统进程表中的预期结果
 * @param check 当前是否已满足条件
 * @param describe 超时诊断
 */
async function waitFor(check, describe) {
	const deadline = performance.now() + 10_000;
	while (performance.now() < deadline) {
		const result = await check();
		if (result) {
			return result;
		}

		await delay(25);
	}

	throw new Error(describe());
}

/**
 * 构造固定模型响应驱动真实安装的 CLI
 * @param request OpenAI 请求
 * @param response 本次 SSE 响应
 */
async function reply(request, response) {
	assert.equal(request.headers.authorization, `Bearer ${gatewayKey}`);
	const chunks = [];
	for await (const chunk of request) {
		chunks.push(chunk);
	}

	const { model, messages } = JSON.parse(Buffer.concat(chunks));
	assert.equal(model, gatewayModel);
	/**
	 * 选取本轮用户输入作为夹具键
	 * @param message 网关接收的消息
	 */
	function isUser(message) {
		return message.role === "user";
	}

	const prompt = messages.findLast(isUser).content;
	const last = messages.at(-1);
	const finished = last.role === "tool";
	let delta;
	if (finished) {
		const result = JSON.parse(last.content);
		const suffix = "exitCode" in result ? `-${result.exitCode}` : "";
		const prefix = prompt === "check workspace" ? sandboxMarker : prompt.replaceAll(" ", "-");
		delta = { role: "assistant", content: `${prefix}-${result.status}${suffix}` };
	} else {
		delta = {
			role: "assistant",
			tool_calls: [{
				index: 0, id: `linux-fixture-${messages.length}`, type: "function",
				function: {
					name: prompt === "read fixture" ? "readFile" : prompt.startsWith("patch ") ? "applyPatch" : "execCommand",
					arguments: JSON.stringify(commands[prompt]),
				},
			}],
		};
	}

	response.writeHead(200, { "Content-Type": "text/event-stream" });
	response.end(`data: ${JSON.stringify({
		id: "nano-linux-fixture", model, created: 1,
		choices: [{ index: 0, delta, finish_reason: finished ? "stop" : "tool_calls" }],
	})}\n\ndata: [DONE]\n\n`);
}

/**
 * 搜索给长运行的夹具进程设置的 argv[0]
 * @param marker 进程名标记
 */
function processPresent(marker) {
	const result = spawnSync("ps", ["-eo", "args="], { encoding: "utf8" });
	assert.equal(result.status, 0);
	/**
	 * 核对当前进程参数的首项
	 * @param line ps 输出的一行
	 */
	function isFixture(line) {
		return line.trimStart().startsWith(`${marker} `);
	}

	return result.stdout.split("\n").some(isFixture);
}

/**
 * 生成安装验收用的用户配置，凭据从夹具进程环境解析
 * @param port 回环网关端口
 */
function settingsFixture(port) {
	return JSON.stringify({
		schemaVersion: 2,
		defaultProfile: gatewayModel,
		providers: {
			fixture: {
				name: "Fixture", type: "openai-compatible", apiType: "chat-completions",
				baseURL: `http://127.0.0.1:${port}/v1`, apiKey: "${OPENAI_API_KEY}",
				models: { [gatewayModel]: { id: gatewayModel, name: gatewayModel, toolCalling: true } },
			},
		},
	});
}

/**
 * 操作外层 Linux PTY，通过实际 nca 验证默认权限、审批和终端恢复
 * @param bin 用户目录安装生成的入口
 * @param workspace 工作区目录
 * @param env 独立用户环境
 * @param unavailable 已观察到的内核能力限制
 */
async function verifyTerminal(bin, workspace, env, unavailable) {
	let transcript = "";
	let serverError;
	let requestCount = 0;
	const state = join(env.XDG_STATE_HOME, "nano-cli-agent");
	/**
	 * 记录夹具故障并结束当前请求
	 * @param request 回环请求
	 * @param response 本次响应流
	 */
	function handleRequest(request, response) {
		requestCount++;
		/**
		 * 向终端等待器交付诊断
		 * @param error 网关夹具异常
		 */
		function fail(error) {
			serverError = error;
			response.destroy();
		}

		void reply(request, response).catch(fail);
	}

	const server = createServer(handleRequest);
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	/**
	 * 在同一记录中保留控制序列和诊断
	 * @param data 外层终端数据
	 */
	function capture(data) {
		transcript += data.toString();
	}

	const entries = {
		new: 'stty cols 112 rows 32; exec "$NANO_E2E_BIN"',
		list: 'stty cols 112 rows 32; exec "$NANO_E2E_BIN" resume',
		exact: 'stty cols 112 rows 32; exec "$NANO_E2E_BIN" resume "$NANO_E2E_SESSION"',
	};
	/**
	 * 让外层 Linux PTY 启动安装入口，按既定参数进入会话
	 * @param entry 新会话、会话列表或精确恢复的启动方式
	 * @param sessionId 精确恢复时使用的完整会话标识
	 */
	function startTerminal(entry, sessionId = "") {
		transcript = "";
		const child = spawn("script", ["-qefc", entries[entry], "/dev/null"], {
			cwd: workspace,
			env: {
				...env, TERM: "xterm-256color", SHELL: "/bin/sh", NANO_E2E_BIN: bin, NANO_E2E_SESSION: sessionId,
				// script 提供 PTY，但不会像终端模拟器一样应答色板查询
				NO_COLOR: "1",
			},
			stdio: ["pipe", "pipe", "pipe"],
		});
		const exited = once(child, "close");
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", capture);
		child.stderr.on("data", capture);
		return { child, exited };
	}

	/**
	 * 等候实际渲染器输出的文本标记
	 * @param marker 预期字符串或正则
	 * @param offset 模拟输入前的记录位置
	 */
	function waitForText(marker, offset = 0) {
		/** 在真实输出中匹配新的文本 */
		function match() {
			if (serverError) {
				throw serverError;
			}

			const text = stripVTControlCharacters(transcript.slice(offset));
			return text.search(marker) !== -1 && text;
		}

		/** 返回有限的测试输出 */
		function describe() {
			return `未等到 ${marker}\n${stripVTControlCharacters(transcript).slice(-3000)}`;
		}

		return waitFor(match, describe);
	}

	/**
	 * 以实际落盘的答复确认轮次已经结束，避免依赖终端增量重绘重复显示的文字
	 * @param text 固定网关返回的唯一完整答复
	 */
	function waitForTurn(text) {
		/** 读取当前唯一的已开始会话，忽略仍在写入的最后一行 */
		async function match() {
			if (serverError) {
				throw serverError;
			}

			try {
				const [id] = await readdir(state);
				if (id === undefined) {
					return false;
				}

				const events = await readFile(join(state, id, "events.jsonl"), "utf8");
				for (const line of events.slice(0, events.lastIndexOf("\n")).split("\n")) {
					if (line === "") {
						continue;
					}

					const { data } = JSON.parse(line);
					if (data.type === "turn.finished" && data.status === "completed" && data.text === text) {
						return true;
					}
				}
			} catch (error) {
				if (error.code !== "ENOENT") {
					throw error;
				}
			}

			return false;
		}

		/** 返回缺失回执时的诊断 */
		function describe() {
			return `未等到轮次结算 ${text}\n${stripVTControlCharacters(transcript).slice(-1500)}`;
		}

		return waitFor(match, describe);
	}

	/**
	 * 等到 CLI 进程安全关闭并恢复外层终端
	 * @param session 本次真实终端进程与退出状态
	 */
	async function closeTerminal(session) {
		session.child.stdin.write("/exit\r");
		const closed = await Promise.race([session.exited, delay(8_000, undefined, { ref: false })]);
		assert.deepEqual(closed, [0, null], stripVTControlCharacters(transcript).slice(-3000));
		assert.ok(transcript.includes("\x1b[?1049l"), "CLI 退出后应恢复外层终端");
	}

	/**
	 * 核对验证重跑、同文件的暂存和未暂存差异及批注草稿
	 * @param child 由真实 PTY 承载的 nca
	 */
	async function verifyReview(child) {
		const checkpoint = requestCount;
		const original = transcript.length;
		child.stdin.write("/review\r");
		await waitForText("当前轮", original);
		await waitForText("R 重跑验证", original);
		const confirmation = transcript.length;
		child.stdin.write("r");
		await waitForText("确认重新运行验证", confirmation);
		const rerun = transcript.length;
		child.stdin.write("\r");
		await waitForText(unavailable ? /重跑.*不可用/u : /重跑.*退出码 0/u, rerun);
		await waitForText("R 重跑验证", rerun);

		const backToChat = transcript.length;
		child.stdin.write("\x1b");
		await waitForText("Ask nca", backToChat);
		const diff = transcript.length;
		child.stdin.write("/diff\r");
		await waitForText("mixed.txt", diff);
		await waitForText("added.txt", diff);
		await waitForText("staged-fixture-line", diff);
		await waitForText("working-fixture-line", diff);
		await waitForText("C 批注", diff);
		const editing = transcript.length;
		child.stdin.write("\x1b[Bc");
		await waitForText(/mixed\.txt · L1/u, editing);
		const saved = transcript.length;
		child.stdin.write("\x1b[200~review draft feedback\x1b[201~\r");
		await waitForText(/1 条批注/u, saved);
		const next = transcript.length;
		child.stdin.write("\x1b[C");
		await waitForText("untracked-fixture-line", next);
		const editingNext = transcript.length;
		child.stdin.write("c");
		await waitForText(/added\.txt · L1/u, editingNext);
		const savedNext = transcript.length;
		child.stdin.write("\x1b[200~second file feedback\x1b[201~\r");
		await waitForText(/2 条批注/u, savedNext);
		const draft = transcript.length;
		child.stdin.write("\r");
		await waitForText("review draft feedback", draft);
		await waitForText("second file feedback", draft);
		assert.equal(requestCount, checkpoint, "重跑验证和转入批注草稿不应调用模型网关");
		assert.equal(run("git", ["show", ":mixed.txt"], workspace, env), "staged-fixture-line\n");
		assert.equal(await readFile(join(workspace, "mixed.txt"), "utf8"), "working-fixture-line\n");

		const cleared = transcript.length;
		child.stdin.write("\x03");
		await waitForText("Ask nca", cleared);
	}

	let session;
	try {
		const settings = join(env.XDG_CONFIG_HOME, "nano-cli-agent", "settings.json");
		await writeFile(settings, settingsFixture(server.address().port), { mode: 0o600 });
		session = startTerminal("new");
		const child = session.child;
		await waitForText("Nano");
		child.stdin.write("read fixture\r");
		await waitForTurn("read-fixture-ok");
		child.stdin.write("check workspace\r");
		if (unavailable) {
			await waitForTurn(`${sandboxMarker}-unavailable`);
		} else {
			await waitForTurn(`${sandboxMarker}-exited-0`);
			assert.equal(await readFile(join(workspace, "inside.txt"), "utf8"), "written in workspace");
			const outside = join(workspace, "..", "outside.txt");
			assert.equal(await readFile(outside, "utf8"), "outside sentinel");
		}

		await verifyReview(child);
		if (!unavailable) {
			child.stdin.write("patch workspace\r");
			await waitForTurn("patch-workspace-applied");
			assert.equal(await readFile(join(workspace, "inside.txt"), "utf8"), "patched in workspace");
			child.stdin.write("patch conflict\r");
			await waitForTurn("patch-conflict-conflict");
			assert.equal(await readFile(join(workspace, "inside.txt"), "utf8"), "patched in workspace");

			child.stdin.write("check hard timeout\r");
			await waitForTurn("check-hard-timeout-timed_out");
			assert.equal(processPresent("nano-linux-timeout-child"), false);
			const denied = transcript.length;
			child.stdin.write("deny terminal\r");
			await waitForText("No, and tell nca", denied);
			child.stdin.write("\r");
			await waitForTurn("deny-terminal-denied");

			const approved = transcript.length;
			child.stdin.write("run terminal\r");
			await waitForText("No, and tell nca", approved);
			const selection = transcript.length;
			child.stdin.write("\x1b[C");
			await waitForText(/›\s*1\.\s*Yes, proceed/u, selection);
			child.stdin.write("\r");
			await waitForText("F6 去交互终端", approved);
			child.stdin.write("\x1b[17~");
			await waitForText(terminalMarker, approved);
			child.stdin.write("linux-terminal-input\r");
			await waitForText("pty-echo:linux-terminal-input", approved);
			// 行列分隔符使用实际字符，避免增量终端更新把空格变成光标移动
			await waitForText(/pty-size:[1-9]\d*x[1-9]\d*/u, approved);
			/** 识别获得宿主权限后实际启动的夹具 */
			function hostChildPresent() {
				return processPresent("nano-linux-host-child");
			}

			/** 报告未找到预期的宿主夹具 */
			function hostChildMissing() {
				return "PTY 夹具进程未启动";
			}

			await waitFor(hostChildPresent, hostChildMissing);
			child.stdin.write("\x1b[17~");
			await delay(120);
			child.stdin.write("/permissions workspace\r");
			/** 以实际进程退出判定撤权，原始终端记录只包含增量渲染 */
			function hostChildGone() {
				return !hostChildPresent();
			}

			/** 报告撤权后未回收的进程 */
			function hostChildStayed() {
				return "撤回宿主权限后 PTY 夹具仍存活";
			}

			await waitFor(hostChildGone, hostChildStayed);
		}

		await closeTerminal(session);

		const [id, ...otherSessions] = await readdir(state);
		assert.match(id, /^[0-9a-f-]{36}$/u);
		assert.deepEqual(otherSessions, []);
		const checkpoint = requestCount;
		const lastReply = unavailable ? `${sandboxMarker}-unavailable` : "run-terminal-running";

		session = startTerminal("list");
		await waitForText("恢复当前目录的会话");
		await waitForText(id);
		session.child.stdin.write("\r");
		await waitForText(lastReply);
		await closeTerminal(session);

		session = startTerminal("exact", id);
		await waitForText(lastReply);
		const reviewStart = transcript.length;
		session.child.stdin.write("/review\r");
		await waitForText("当前轮", reviewStart);
		if (!unavailable) {
			await waitForText(/上次运行.*已停止/u, reviewStart);
		}

		session.child.stdin.write("\x1b");
		await delay(120);
		await closeTerminal(session);
		assert.equal(requestCount, checkpoint, "恢复会话不应再次向网关请求或重放工具");
	} finally {
		session?.child.kill();
		server.closeAllConnections();
		server.close();
	}
}

/**
 * 强制退出监督 Node，检查逃离原进程组的子进程仍被回收
 * @param node 发布包的 Node
 * @param execution 已装包内本地执行后端
 * @param workspace 临时工作区
 * @param env 独立用户环境
 */
async function verifySupervisorLoss(node, execution, workspace, env) {
	const child = spawn(node, ["--input-type=module", "-e", [
		"const { createLinuxExecutionBackend } = await import(process.argv[1]);",
		"const cwd = process.cwd();",
		"const request = { workspaceRoot: cwd, cwd, scope: 'host', inputMode: 'none', description: 'fixture',",
		"action: { kind: 'command', command: \"setsid bash -c 'exec -a nano-linux-orphan-child sleep 120' & wait\" }};",
		"const job = await createLinuxExecutionBackend().commands.start(request, () => {}, new AbortController().signal);",
		"if (job.status !== 'started') throw new Error(JSON.stringify(job));",
		"await job.process.exited;",
	].join("\n"), pathToFileURL(execution).href], { cwd: workspace, env, stdio: "inherit" });
	const exited = once(child, "close");
	/** 识别独立进程组中的失联夹具 */
	function orphanPresent() {
		return processPresent("nano-linux-orphan-child");
	}

	/** 确认已回收进程组外的受管夹具 */
	function orphanGone() {
		return !orphanPresent();
	}

	/** 报告未找到预期的回收夹具 */
	function orphanMissing() {
		return "失联回收夹具未启动";
	}

	/** 报告未回收的子进程 */
	function orphanStayed() {
		return "CLI 异常退出后子进程仍存活";
	}

	try {
		await waitFor(orphanPresent, orphanMissing);
		child.kill("SIGKILL");
		await exited;
		await waitFor(orphanGone, orphanStayed);
	} finally {
		child.kill("SIGKILL");
	}
}

/**
 * 创建含暂存、未暂存和未跟踪改动的真实 Git 夹具
 * @param workspace 隔离的测试工作区
 * @param env 独立用户环境
 */
async function prepareReviewWorktree(workspace, env) {
	run("git", ["init", "-q"], workspace, env);
	await writeFile(join(workspace, ".git", "info", "exclude"),
		".nano-cli-agent-history.jsonl\nfixture.txt\ninside.txt\noutside-link\n");
	const mixed = join(workspace, "mixed.txt");
	await writeFile(mixed, "base-fixture-line\n");
	run("git", ["add", "--", "mixed.txt"], workspace, env);
	run("git", ["-c", "user.name=Review Fixture", "-c", "user.email=review@example.test", "commit", "-qm", "fixture"],
		workspace, env);
	await writeFile(mixed, "staged-fixture-line\n");
	run("git", ["add", "--", "mixed.txt"], workspace, env);
	await writeFile(mixed, "working-fixture-line\n");
	await writeFile(join(workspace, "added.txt"), "untracked-fixture-line\n");
}

/** 构建、离线安装和验证 Linux 发布包 */
async function verifyPackage() {
	assert.equal(process.platform, "linux");
	assert.equal(process.arch, "x64");
	assert.notEqual(process.getuid(), 0);
	const fixture = await mkdtemp("/tmp/nano-linux-package-");
	try {
		const env = releaseEnvironment();
		pnpm(repo, ["release"], env);
		const manifest = JSON.parse(await readFile(join(repo, "package.json"), "utf8"));
		const artifact = join(repo, "release", `${manifest.name}-${manifest.version}-linux-x64.tar.gz`);
		const bundle = join(fixture, "安装 package");
		const home = join(fixture, "用户 home");
		const workspace = join(fixture, "工作 space");
		const config = join(fixture, "config");
		const state = join(fixture, "state");
		for (const path of [bundle, home, workspace, join(config, "nano-cli-agent")]) {
			await mkdir(path, { recursive: true });
		}
		const packageContents = spawnSync("tar", ["-tzf", artifact], { encoding: "utf8" });
		assert.equal(packageContents.status, 0);
		assert.ok(packageContents.stdout.split("\n").includes(".nca/settings.example.json"));
		assert.doesNotMatch(packageContents.stdout, /(?:^|\/)(?:\.env[^/\n]*|\.nca\/settings\.json)$/mu);
		run("tar", ["-xzf", artifact, "-C", bundle], fixture, env);

		const userEnv = {
			...env, HOME: home, XDG_CONFIG_HOME: config, XDG_STATE_HOME: state, PATH: "/usr/bin:/bin", LANG: "C.UTF-8",
			OPENAI_API_KEY: gatewayKey,
		};
		delete userEnv.NCA_PROFILE;
		const bin = join(home, ".local", "bin", "nca");
		const versions = join(home, ".local", "share", "nano-cli-agent", "versions");
		const settings = join(config, "nano-cli-agent", "settings.json");
		await mkdir(join(home, ".local", "bin"), { recursive: true });
		await writeFile(bin, "custom command");
		const collision = spawnSync(join(bundle, "install.sh"), [], { cwd: fixture, env: userEnv });
		assert.equal(collision.status, 1);
		assert.equal(await readFile(bin, "utf8"), "custom command");
		await assert.rejects(readFile(settings, "utf8"), { code: "ENOENT" });
		await rm(bin);

		run(join(bundle, "install.sh"), [], fixture, userEnv);
		run(bin, ["--help"], workspace, userEnv);
		assert.equal((await readdir(versions)).length, 1);
		const sample = await readFile(join(bundle, ".nca", "settings.example.json"), "utf8");
		assert.deepEqual(JSON.parse(await readFile(settings, "utf8")), JSON.parse(sample));

		const previous = await readFile(join(versions, "..", "current"), "utf8");
		const outdated = JSON.stringify({ webSearch: false });
		await writeFile(settings, outdated, { mode: 0o600 });
		const refused = spawnSync(join(bundle, "install.sh"), [], { cwd: fixture, env: userEnv, encoding: "utf8" });
		assert.equal(refused.status, 1);
		assert.match(refused.stderr, /schemaVersion/u);
		assert.equal(await readFile(settings, "utf8"), outdated);
		assert.equal(await readFile(join(versions, "..", "current"), "utf8"), previous);
		assert.equal((await readdir(versions)).length, 1);

		const configuration = settingsFixture(1);
		await writeFile(settings, configuration, { mode: 0o600 });
		run(join(bundle, "install.sh"), [], fixture, userEnv);
		assert.equal((await readdir(versions)).length, 2);
		assert.equal(await readFile(settings, "utf8"), configuration);
		run(join(bundle, "install.sh"), [], fixture, userEnv);
		assert.equal((await readdir(versions)).length, 3);
		assert.equal(await readFile(settings, "utf8"), configuration);
		const current = (await readFile(join(versions, "..", "current"), "utf8")).trim();
		const installed = join(versions, current);
		const root = join(installed, "node_modules", manifest.name);
		for (const dataset of ["shell-tools", "agent-multiturn"]) {
			assert.ok(JSON.parse(await readFile(join(root, "evals", "data", `${dataset}.json`), "utf8")).length > 0);
		}

		const doctor = run(bin, ["-C", "工作 space", "doctor"], fixture, userEnv);
		assert.match(doctor, /文件读取.*工作 space/u);
		assert.match(doctor, /模型配置 · nano-linux-config-model/u);
		assert.match(doctor, /已跳过.*网关连通性/u);
		await writeFile(join(workspace, "fixture.txt"), "工作区读取夹具\n");
		await writeFile(join(fixture, "outside.txt"), "outside sentinel");
		await symlink("../outside.txt", join(workspace, "outside-link"));
		await prepareReviewWorktree(workspace, userEnv);
		const execution = join(root, "dist", "agent", "execution", "linux");
		const { linuxExecutionUnavailable } = await import(pathToFileURL(join(execution, "process.js")).href);
		const unavailable = linuxExecutionUnavailable();
		if (unavailable && !allowUnavailable) {
			throw new Error(unavailable);
		}

		await verifyTerminal(bin, workspace, userEnv, unavailable);
		if (unavailable) {
			console.log(`Linux 安装及不可用路径验收通过。完整隔离验收未运行。${unavailable}`);
		} else {
			await verifySupervisorLoss(join(installed, "node"), join(execution, "backend.js"), workspace, userEnv);
			console.log("Linux 安装包、真实 TUI、工作区隔离、宿主 PTY 与进程回收验收通过。");
		}
	} finally {
		await rm(fixture, { recursive: true, force: true });
	}
}

await verifyPackage();
