import { COMMANDS, interactiveSlashCommands } from "./commands";
import { HUMAN_CONNECT_CONSENT_SCOPES } from "@tedix/mcp-shared/auth/consent-scopes";
import { CLI_VERSION } from "./shared";
import { workUsage } from "./work-usage";
import {
	findTopLevelCommand,
	TOP_LEVEL_COMMANDS,
	type CliApproval,
	type CliAvailability,
	type CliCommandSurface,
	type CliExitCode,
	type CliMutability,
	type CliOutput,
} from "./command-registry";

const DIRECT_WRITE_COMMANDS = new Set([
	"rename",
	"pin",
	"unpin",
	"delete",
	"approve",
	"reject",
	"cancel",
	"retry",
	"steer",
	"goal",
]);
const INTERACTIVE_OVERRIDES = new Set(["runs", "rename"]);
const INTERACTIVE_READ_COMMANDS = new Set([
	"help",
	"runs",
	"wait",
	"workspaces",
	"sessions",
]);

export type CliTargeting =
	| "local"
	| "account"
	| "organization"
	| "aggregate-or-organization"
	| "worker";

export interface CliHelpCommand {
	targeting: CliTargeting;
	/** Authored CLI syntax from the command's existing usage, not MCP capabilities. */
	usage: string | null;
	invocations: string[];
	aliases: string[];
	approval: CliApproval;
	availability: CliAvailability[];
	interactiveOnly: boolean;
	invocation: string;
	exitCodes: CliExitCode[];
	mutability: CliMutability;
	name: string;
	output: CliOutput[];
	summary: string;
	surface: CliCommandSurface;
}

function commandDetails(
	name: string,
	surface: CliCommandSurface,
): Pick<CliHelpCommand, "targeting" | "usage" | "invocations"> {
	const usage = findTopLevelCommand(name)?.help?.() ?? null;
	const invocations =
		usage
			?.split("\n")
			.map((line) => line.trim())
			.filter(
				(line) => line.startsWith(`tedix ${name} `) || line === `tedix ${name}`,
			) ?? [];
	const targeting: CliTargeting =
		name === "orgs"
			? "account"
			: name === "code" || name === "mcp"
				? "aggregate-or-organization"
				: name === "tedi" || name === "tedis"
					? "worker"
					: name === "threads" || surface !== "local"
						? "organization"
						: "local";
	return { targeting, usage, invocations: [...new Set(invocations)] };
}

/** One complete inventory powers human and machine help. */
export function commandInventory(): CliHelpCommand[] {
	const generalExitCodes: CliExitCode[] = [
		{ code: 0, meaning: "Command completed successfully" },
		{ code: 1, meaning: "CLI usage, authentication, or network error" },
	];
	const needsApproval: CliExitCode = {
		code: 4,
		meaning: "Run is waiting for approval",
	};
	const homeTurnExitCodes: CliExitCode[] = [
		...generalExitCodes,
		{ code: 2, meaning: "Run failed or canceled, or a write was declined" },
		{
			code: 3,
			meaning: "Poll budget expired while the server run remained active",
		},
		needsApproval,
	];
	const shell = [
		...TOP_LEVEL_COMMANDS.map((spec): CliHelpCommand => ({
			...commandDetails(spec.name, spec.surface),
			name: spec.name,
			aliases: [...(spec.aliases ?? [])],
			invocation: `tedix ${spec.name}${spec.argHint ? ` ${spec.argHint}` : ""}`,
			summary: spec.summary,
			surface: spec.surface,
			availability: ["shell"],
			interactiveOnly: false,
			exitCodes: spec.name === "chat" ? homeTurnExitCodes : generalExitCodes,
			mutability: spec.mutability,
			approval: spec.approval ?? "none",
			output: [...spec.output],
		})),
		...COMMANDS.map((spec): CliHelpCommand => ({
			...commandDetails(spec.name, "home"),
			name: spec.name,
			aliases: [...(spec.aliases ?? [])],
			invocation: `tedix ${spec.name}${spec.argHint ? ` ${spec.argHint}` : ""}`,
			summary: spec.summary,
			surface: "home",
			availability: INTERACTIVE_OVERRIDES.has(spec.name)
				? ["shell"]
				: ["shell", "interactive"],
			interactiveOnly: false,
			exitCodes:
				spec.name === "tail"
					? [
							...generalExitCodes,
							{ code: 2, meaning: "Run failed or was canceled" },
							needsApproval,
							{ code: 130, meaning: "Event stream interrupted by SIGINT" },
						]
					: spec.name === "approve"
						? homeTurnExitCodes
						: generalExitCodes,
			mutability: DIRECT_WRITE_COMMANDS.has(spec.name) ? "write" : "read",
			approval:
				spec.name === "approve" || spec.name === "reject" ? "explicit" : "none",
			output: spec.name === "tail" ? ["human", "ndjson"] : ["human", "json"],
		})),
	];
	const interactiveOnly = interactiveSlashCommands()
		.filter((row) => row.source === "interactive")
		.map((row): CliHelpCommand => ({
			targeting: "organization",
			usage: null,
			invocations: [],
			name: row.name,
			aliases: [],
			invocation: `/${row.name}${row.argHint ? ` ${row.argHint}` : ""}`,
			summary: row.description,
			surface: "home",
			availability: ["interactive"],
			interactiveOnly: true,
			exitCodes: generalExitCodes,
			mutability: INTERACTIVE_READ_COMMANDS.has(row.name) ? "read" : "write",
			approval: "none",
			output: ["human"],
		}));
	return [...shell, ...interactiveOnly];
}

const CLI_HELP_SCHEMA_VERSION = "tedix.cli.help.v1";

export interface CliHelpDocument {
	cliVersion: string;
	commands: CliHelpCommand[];
	targeting: {
		workspaceOption: string;
		organizationOption: string;
		organizationEnvironment: string;
		precedence: string;
		enforcement: string;
	};
	permissions: {
		availableConnectScopes: readonly string[];
		selection: string;
		enforcement: string;
	};
	dynamicAuthority: { description: string; discovery: string };
	program: "tedix";
	query: { command: string | null };
	schemaVersion: typeof CLI_HELP_SCHEMA_VERSION;
}

export function machineHelp(command?: string): CliHelpDocument {
	const inventory = commandInventory();
	let commands = inventory;
	let canonical: string | null = null;
	if (command) {
		const match = inventory.find(
			(row) =>
				!row.interactiveOnly &&
				(row.name === command || row.aliases.includes(command)),
		);
		if (!match) {
			throw new Error(
				`Unknown help topic "${command}". Run \`tedix help --json\` for the command inventory.`,
			);
		}
		commands = [match];
		canonical = match.name;
	}
	return {
		schemaVersion: CLI_HELP_SCHEMA_VERSION,
		cliVersion: CLI_VERSION,
		program: "tedix",
		query: { command: canonical },
		targeting: {
			workspaceOption: "-w, --workspace <profile>",
			organizationOption: "--organization <target>",
			organizationEnvironment: "TEDIX_ORGANIZATION",
			precedence:
				"Explicit organization option overrides the terminal environment; otherwise one selected organization resolves automatically. Context bind/connect pin an exact selected organization ID independently.",
			enforcement:
				"A target selects where a command runs. The gateway checks live consent, membership and permissions; targeting grants no access.",
		},
		permissions: {
			availableConnectScopes: HUMAN_CONNECT_CONSENT_SCOPES,
			selection:
				"Ordinary Connect login offers these permissions and initially selects reads. Explicit profiles restrict the request; auth status reports the actual grant.",
			enforcement:
				"Reads inspect data; writes change it; administration manages it. Connected-app permissions govern linked providers. Runtime discovery and authorization remain authoritative for each tool.",
		},
		dynamicAuthority: {
			discovery:
				'discover.search({ query, limit }) → discover.describe("namespace.tool")',
			description:
				"Runtime MCP capabilities are dynamic; discover.search is authoritative, not this CLI command inventory.",
		},
		commands,
	};
}

function rows(commands: CliHelpCommand[]): string[] {
	return commands.flatMap((command) => {
		const aliases = command.aliases.length
			? ` (aliases: ${command.aliases.join(", ")})`
			: "";
		const invocation = `${command.invocation}${aliases}`;
		return invocation.length <= 34
			? [`  ${invocation.padEnd(36)}${command.summary}`]
			: [`  ${invocation}`, `      ${command.summary}`];
	});
}

/** Compact root help: orientation first, with details progressively disclosed. */
export function rootHelp(): string {
	return [
		"Tedix CLI — a platform for agents, apps, and work",
		"A small program on your machine (public beta). Tedix Cloud is an invited beta.",
		"",
		"Get started:",
		"  tedix login                          Choose organizations and permissions",
		"  tedix                                Open a conversation",
		'  tedix ask "<message>"                Send a message and wait for the result',
		"  tedix status                         Check active work and approvals",
		"",
		"Work and automate:",
		"  tedix work <verb>                    Coordinate Work Items",
		"  tedix output <list|show>             List or read workspace Outputs",
		"  tedix tedi <target> <verb>           Work with a specific tedi agent",
		'  tedix code "<js>"                    Run a direct MCP Gateway operation',
		"  tedix mcp call <method>              Send one raw MCP JSON-RPC request",
		"  tedix flow run --file <plan.ts>      Run a one-off sequence of operations",
		"  tedix skill <verb>                   Find or run a reusable organization skill",
		"  tedix workflow <verb>                Inspect the execution engine behind automations",
		"  tedix factory <verb>                 Build a factory from a goal; check its health",
		"  tedix connections <list|accounts>   List personal connections or organization account access",
		"  tedix usage                          Show organization usage and cost",
		"  tedix memory revisions              List recent organization memory revisions",
		"  tedix residency <show|providers>    Read model data residency settings",
		"",
		"Follow up:",
		"  tedix run <id>                       Read a run result",
		"  tedix approve <id>                   Approve a pending action",
		"  tedix cancel <id>                    Cancel a run",
		"  tedix auth status                    Check your workspace and connection",
		"",
		"Common options:",
		"  -w, --workspace <name>               Choose a saved connection profile",
		"  --organization <target>             Choose an authorized organization",
		"  --json                               Print machine-readable output",
		"  --no-color                           Disable colors",
		"  -h, --help                           Show help",
		"  -v, --version                        Print the CLI version",
		"",
		"More help:",
		"  tedix <command> --help               Options and examples for one command",
		"  tedix help --all                     Show the command map (alias: --map)",
		"  tedix help --json [command]          Machine-readable command inventory",
		"  tedix help exit-codes                Exit status for scripts",
		"  tedix completion <bash|zsh|fish>     Print a tab-completion script for your shell",
		"",
		"Use --no-poll with ask to return after dispatch; the run continues on the server.",
		"Set TEDIX_ORGANIZATION for this terminal; --organization overrides it.",
		"Global options may appear before or after the command.",
	].join("\n");
}

/** Complete human command map, including interactive-only slash commands. */
export function commandMap(): string {
	const inventory = commandInventory();
	const shell = inventory.filter((row) => !row.interactiveOnly);
	const interactive = inventory.filter((row) => row.interactiveOnly);
	return [
		"Tedix CLI command map",
		"",
		"Execution: Home preserves conversations; code calls the gateway directly.",
		"Recipes reuse gateway calls; tedi targets one worker. Local commands manage this machine.",
		"Discover dynamic gateway tools through code: discover.search({ query, limit }).",
		'Use discover.describe("namespace.tool") when you need the exact input schema.',
		"",
		"Shell commands:",
		...rows(shell),
		"",
		"Interactive-only slash commands (may override a same-named shell verb):",
		...rows(interactive),
		"",
		"Use `tedix <command> --help` for focused details.",
		"Use `tedix help --json [command]` for the versioned machine schema.",
		"Dynamic MCP tools are discovered at runtime with discover.search().",
	].join("\n");
}

export function exitCodeHelp(): string {
	return `Tedix CLI exit codes

General:
  0  Command completed successfully
  1  CLI usage, authentication, or network error

Home turns (tedix, chat, ask, chat -p, and approve when following the run):
  2  Run failed/canceled, or a requested write was declined
  3  Poll budget expired while the server run remained active; this is not a failure
  4  Run is waiting for approval

Streaming:
  2  A tail event stream ended with a failed or canceled run
  4  A tail event stream ended with a run waiting for approval
  130  A tail event stream was interrupted with SIGINT

With exit 3 or 4, check the run with \`tedix run <homeRunId>\`.
Use \`tedix help --json [command]\` for command-scoped exit-code metadata.
`;
}

export function topLevelHelp(name: string, verb?: string): string {
	if (name === "work") return workUsage(verb);
	const topLevel = findTopLevelCommand(name);
	if (topLevel?.help) return topLevel.help();
	const direct = COMMANDS.find(
		(command) => command.name === name || command.aliases?.includes(name),
	);
	const command = topLevel
		? commandInventory().find(
				(row) => !row.interactiveOnly && row.name === topLevel.name,
			)
		: direct
			? commandInventory().find(
					(row) => !row.interactiveOnly && row.name === direct.name,
				)
			: undefined;
	if (!command) return rootHelp();
	return [
		command.invocation,
		"",
		command.summary,
		"",
		`Surface: ${command.surface}`,
		`Output: ${command.output.join(", ")}`,
		`Mutability: ${command.mutability}`,
		"",
		"Options:",
		"  -w, --workspace <name>  Use a saved workspace",
		"  --json                  Print machine-readable output when supported",
		"  -h, --help              Show this help",
		"",
		"Run `tedix help --json " + command.name + "` for machine metadata.",
	].join("\n");
}
