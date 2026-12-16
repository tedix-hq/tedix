import { ACCOUNT_COMMANDS } from "./command-registry-account";
import { RUNNER_COMMANDS } from "./command-registry-runner";
import { WORK_COMMANDS } from "./command-registry-work";

export type CliCommandSurface =
	| "gateway-direct"
	| "gateway-recipe"
	| "home"
	| "local"
	| "mixed";
export type CliMutability = "read" | "write" | "mixed";
export type CliApproval = "none" | "explicit";
export type CliOutput = "human" | "json" | "ndjson";
export type CliAvailability = "shell" | "interactive";

export interface CliExitCode {
	code: number;
	meaning: string;
}

export interface TopLevelCommandSpec {
	aliases?: readonly string[];
	approval?: CliApproval;
	argHint?: string;
	help?: () => string;
	mutability: CliMutability;
	name: string;
	output: readonly CliOutput[];
	summary: string;
	surface: CliCommandSurface;
	/** Subcommands the usage text does not spell as `tedix <name> <verb>` lines. */
	verbs?: () => readonly string[];
}

/** Canonical shell command inventory. Aliases resolve to, but never duplicate, a row. */
export const TOP_LEVEL_COMMANDS: readonly TopLevelCommandSpec[] = [
	...ACCOUNT_COMMANDS,
	...RUNNER_COMMANDS,
	...WORK_COMMANDS,
];

const TOP_LEVEL_BY_NAME = new Map<string, TopLevelCommandSpec>(
	TOP_LEVEL_COMMANDS.flatMap((spec) =>
		[spec.name, ...(spec.aliases ?? [])].map(
			(name) => [name, spec] as [string, TopLevelCommandSpec],
		),
	),
);

export function findTopLevelCommand(
	name: string,
): TopLevelCommandSpec | undefined {
	return TOP_LEVEL_BY_NAME.get(name);
}
