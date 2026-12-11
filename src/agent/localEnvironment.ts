const excludedKeys: Set<string> = new Set([
	"OPENAI_API_KEY", "DEEPSEEK_API_KEY", "DEEPSEEK_SEARCH_API_KEY", "LMNR_PROJECT_API_KEY", "ELECTRON_RUN_AS_NODE",
]);

/**
 * 将用户 profile 声明的变量加入本地子进程净化列表
 * @param name 配置中保存的凭据环境变量名
 */
export function registerModelCredentialVariable(name: string): void {
	excludedKeys.add(name.toUpperCase());
}

/**
 * 复制供 Git、VS Code 和诊断探针继承的环境，移除模型和追踪凭据
 * @param env 当前进程或测试调用者的环境
 */
export function localChildEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const child: NodeJS.ProcessEnv = {};
	for (const [name, value] of Object.entries(env)) {
		if (!excludedKeys.has(name.toUpperCase())) {
			child[name] = value;
		}
	}

	return child;
}
