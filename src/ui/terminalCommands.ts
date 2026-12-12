type TCommandAction = "help" | "status" | "permissions" | "home" | "new" | "resume" | "diff" | "review" |
	"plan" | "model" | "settings" | "projects" | "rename" | "archive" | "doctor" | "verify" | "exit";

interface ICommandDefinition {
	/** 菜单与帮助显示的简要用途 */
	readonly description: string;
	/** 负责处理此命令的入口 */
	readonly action: TCommandAction;
	/** 是否将命令名后的内容交给处理器解释 */
	readonly acceptsArguments: boolean;
}

/** 已开放的本地命令，同时决定建议的默认顺序 */
export const terminalCommands = {
	"/help": { action: "help", description: "show keyboard shortcuts", acceptsArguments: false },
	"/status": {
		action: "status", description: "show current session configuration and token usage", acceptsArguments: false,
	},
	"/permissions": { action: "permissions", description: "view or change write permissions", acceptsArguments: true },
	"/plan": { action: "plan", description: "start planning or inspect the current plan", acceptsArguments: true },
	"/model": { action: "model", description: "pick the session model and reasoning effort", acceptsArguments: true },
	"/settings": {
		action: "settings", description: "open the settings dashboard", acceptsArguments: false,
	},
	"/projects": { action: "projects", description: "open a recent workspace", acceptsArguments: false },
	"/home": { action: "home", description: "go to the start of the conversation", acceptsArguments: false },
	"/new": { action: "new", description: "start a new session", acceptsArguments: true },
	"/resume": {
		action: "resume", description: "open the session list or resume a session by ID", acceptsArguments: true,
	},
	"/rename": { action: "rename", description: "give the current session a title", acceptsArguments: true },
	"/archive": { action: "archive", description: "archive the current session", acceptsArguments: false },
	"/doctor": { action: "doctor", description: "check local readiness or test the gateway", acceptsArguments: true },
	"/diff": { action: "diff", description: "inspect current Git changes", acceptsArguments: false },
	"/review": { action: "review", description: "inspect verification and turn evidence", acceptsArguments: false },
	"/verify-change": {
		action: "verify", description: "--test path [--lint --types --fix] -- task", acceptsArguments: true,
	},
	"/exit": { action: "exit", description: "exit nca", acceptsArguments: false },
} satisfies Readonly<Record<string, ICommandDefinition>>;

export type TTerminalCommand = keyof typeof terminalCommands;
export type TTerminalAction = typeof terminalCommands[TTerminalCommand]["action"];

interface IParsedTerminalCommand {
	/** 分发目标来自菜单和帮助共用的命令表 */
	readonly action: TTerminalAction;
	/** 参数保留原有大小写和内部空白 */
	readonly argumentsText: string;
}

export const commandNames: readonly TTerminalCommand[] = Object.keys(terminalCommands) as TTerminalCommand[];

/**
 * 解析可用的本地命令并保留原始参数
 * @param input 用户提交的完整草稿
 */
export function parseTerminalCommand(input: string): IParsedTerminalCommand | undefined {
	const fields: Record<string, string> | undefined =
		/^\s*(?<name>\S+)(?:\s+(?<args>\S[\s\S]*))?\s*$/u.exec(input)?.groups;
	const lower: string = fields?.["name"]?.toLowerCase() ?? "";
	const name: string = lower === "exit" || lower === "quit" ? "/exit" : lower;
	if (!Object.hasOwn(terminalCommands, name)) {
		return undefined;
	}

	const command: ICommandDefinition = terminalCommands[name as TTerminalCommand];
	const argumentsText: string = fields?.["args"] ?? "";
	return argumentsText === "" || command.acceptsArguments ? { action: command.action, argumentsText } : undefined;
}

/**
 * 判断编辑内容是否可补全为本地命令
 * @param input 当前草稿原文
 */
export function commandMatches(input: string): TTerminalCommand[] {
	if (!/^\/[a-z-]*$/iu.test(input)) {
		return [];
	}

	const prefix: string = input.toLowerCase();
	/**
	 * 保留匹配当前前缀的命令
	 * @param name 命令的规范名称
	 */
	function matches(name: TTerminalCommand): boolean {
		return name.startsWith(prefix);
	}

	return commandNames.filter(matches);
}
