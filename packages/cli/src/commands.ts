import type { CommandSpec } from "./command-types";
import { CONVERSATION_COMMANDS } from "./commands-conversation";
import { GOAL_COMMANDS } from "./commands-goal";
import { RUN_CONTROL_COMMANDS } from "./commands-run-control";
import { RUN_READ_COMMANDS, TRACES_COMMAND } from "./commands-run-read";
import { INTERACTIVE_COMMANDS, type InteractiveCommandSpec } from "./shared";

export const COMMANDS: CommandSpec[] = [
	...RUN_READ_COMMANDS,
	...CONVERSATION_COMMANDS,
	TRACES_COMMAND,
	...RUN_CONTROL_COMMANDS,
	...GOAL_COMMANDS,
];

const BY_NAME: Map<string, CommandSpec> = new Map(
	COMMANDS.flatMap((spec) =>
		[spec.name, ...(spec.aliases ?? [])].map(
			(name) => [name, spec] as [string, CommandSpec],
		),
	),
);

export function findCommand(name: string): CommandSpec | undefined {
	return BY_NAME.get(name);
}

/** Slash-command names (for interactive tab-completion). */
export function commandNames(): string[] {
	return [...COMMANDS.map((spec) => `/${spec.name}`), "/help", "/exit"];
}

/** Registry-driven interactive help (kept in sync with COMMANDS, no drift). */
export function formatCommandHelp(): string {
	// Pad to a column, but always keep ≥2 spaces — a long invocation (e.g.
	// /child-evidence <delegatedTediId> <childRunId>) used to collide with its
	// summary when it overflowed padEnd(38).
	const pad = (s: string) => (s.length >= 38 ? `${s}  ` : s.padEnd(38));
	const rows = COMMANDS.map((spec) => {
		const invocation = `/${spec.name}${spec.argHint ? ` ${spec.argHint}` : ""}`;
		return `  ${pad(invocation)}${spec.summary}`;
	});
	return [
		"Commands (also usable as `tedix <name>` outside chat):",
		...rows,
		`  ${pad("/help")}Show this list`,
		`  ${pad("/exit")}Quit (or Ctrl-D)`,
	].join("\n");
}

const INTERACTIVE_OVERRIDES = new Set(["runs", "rename"]);

function formatInteractiveRows(
	rows: readonly InteractiveCommandSpec[],
): string[] {
	return rows.flatMap((row) => {
		const invocation = `/${row.name}${row.argHint ? ` ${row.argHint}` : ""}`;
		const inline = `  ${invocation.padEnd(34)}${row.summary}`;
		return inline.length <= 78
			? [inline]
			: [`  ${invocation}`, `      ${row.summary}`];
	});
}

/** TUI menu data from the same command definitions as its help. */
export function interactiveSlashCommands(): Array<{
	argHint?: string;
	description: string;
	name: string;
	source: "home" | "interactive";
}> {
	return [
		...INTERACTIVE_COMMANDS.map(({ argHint, name, summary }) => ({
			...(argHint ? { argHint } : {}),
			description: summary,
			name,
			source: "interactive" as const,
		})),
		...COMMANDS.filter((spec) => !INTERACTIVE_OVERRIDES.has(spec.name)).map(
			({ argHint, name, summary }) => ({
				...(argHint ? { argHint } : {}),
				description: summary,
				name,
				source: "home" as const,
			}),
		),
	];
}

/** Focused, collision-free command reference for the interactive Ink REPL. */
export function formatInteractiveCommandHelp(): string {
	const homeCommands = COMMANDS.filter(
		(spec) => !INTERACTIVE_OVERRIDES.has(spec.name),
	).map(({ argHint, name, summary }) => ({ argHint, name, summary }));
	return [
		"Interactive commands:",
		...formatInteractiveRows(INTERACTIVE_COMMANDS),
		"",
		"Choosing a surface:",
		"  Stay here (Home) for durable conversations, rationale, delegation,",
		"  and approvals. Ask Home to discover and use tenant tools, skills, resources,",
		"  or prompts when available.",
		"  Use `tedix code '<js>'` for stateless gateway calls; start with",
		"  discover.search({ query, limit: 1 }), then use discover.describe(callable)",
		"  to inspect the exact input schema for the returned callable.",
		"  Use `tedix flow run --file <plan.ts> --watch` for roughly 10+ tool steps.",
		"",
		"Home inspection and control:",
		...formatInteractiveRows(homeCommands),
	].join("\n");
}
