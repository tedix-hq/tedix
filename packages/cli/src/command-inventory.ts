import { COMMANDS, interactiveSlashCommands } from "./commands";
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
