/** Commands dispatched before gateway option parsing; they take only their own flags. */
export const LOCAL_COMMANDS = [
	"setup",
	"dev",
	"hooks",
	"host-agent",
	"supervise",
	"learn",
	"storage",
];

/** Local commands accept the workspace selector used by shared agent wrappers. */
export function localCommandArgs(argv: string[]): string[] {
	let commandIndex = 0;
	while (commandIndex < argv.length) {
		const arg = argv[commandIndex]!;
		if (arg === "-w" || arg === "--workspace" || arg === "--organization")
			commandIndex += 2;
		else if (
			arg.startsWith("--workspace=") ||
			arg.startsWith("--organization=")
		)
			commandIndex++;
		else break;
	}
	if (!LOCAL_COMMANDS.includes(argv[commandIndex] ?? "")) return argv;
	const contextAction = argv.slice(commandIndex, commandIndex + 4);
	const appliesWorkspace =
		(contextAction[0] === "learn" && contextAction[1] === "import-memory") ||
		(contextAction[0] === "setup" &&
			contextAction[1] === "agents" &&
			contextAction[2] === "sync-opencode") ||
		(contextAction[0] === "setup" &&
			contextAction[1] === "agents" &&
			contextAction[2] === "context" &&
			[
				"bind",
				"connect",
				"set-default-organization",
				"session-reporting",
			].includes(contextAction[3] ?? ""));
	const args: string[] = [];
	let workspace: string | undefined;
	let organization: string | undefined;
	let positionalOnly = false;
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i]!;
		if (
			!positionalOnly &&
			(argv[commandIndex] === "host-agent" ||
				argv[commandIndex] === "supervise" ||
				(argv[commandIndex] === "setup" && contextAction[1] === "agents") ||
				appliesWorkspace) &&
			(arg === "--organization" || arg.startsWith("--organization="))
		) {
			const value =
				arg === "--organization"
					? argv[++i]
					: arg.slice("--organization=".length);
			if (!value || value.startsWith("-"))
				throw new Error("--organization requires an organization name");
			if (appliesWorkspace) organization = value;
		} else if (!positionalOnly && (arg === "-w" || arg === "--workspace")) {
			if (!argv[i + 1] || argv[i + 1]!.startsWith("-"))
				throw new Error(`${arg} requires a workspace name`);
			workspace = argv[++i];
		} else if (!positionalOnly && arg.startsWith("--workspace=")) {
			if (!arg.slice("--workspace=".length))
				throw new Error("--workspace requires a workspace name");
			workspace = arg.slice("--workspace=".length);
		} else {
			args.push(i === commandIndex && arg === "supervise" ? "host-agent" : arg);
			if (arg === "--") positionalOnly = true;
		}
	}
	if (appliesWorkspace && workspace) args.push("--workspace", workspace);
	if (organization) args.push("--organization", organization);
	return args;
}

export function withoutJsonFlag(args: string[]): string[] {
	const separator = args.indexOf("--");
	return args.filter(
		(arg, index) => arg !== "--json" || (separator >= 0 && index > separator),
	);
}

export async function rejectUnsupportedJson(
	command: string,
	json: boolean,
	humanOnly = false,
): Promise<boolean> {
	if (!json) return false;
	const { findTopLevelCommand } = await import("./command-registry");
	const spec = findTopLevelCommand(command);
	if (!spec || (!humanOnly && spec.output.some((format) => format !== "human")))
		return false;
	console.error(
		JSON.stringify({ error: `--json is not supported by tedix ${spec.name}` }),
	);
	process.exitCode = 2;
	return true;
}
