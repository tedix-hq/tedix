/**
 * Standing machine grants: a machine's owner lets one tedi make one kind of
 * call on that machine for up to 30 days, without a chat with a signed-in
 * person and without an approval card for each call. A grant names one tool,
 * or every write tool, and may narrow it to one approved folder and, for
 * `run_command`, one command: `git status` exactly, or `git status:*` for that
 * command followed by any arguments. One request may grant several commands
 * at once; each becomes its own grant that is listed and revoked apart.
 * A combined check such as `cd <folder> && pwd && git status --short` is
 * covered only when a grant covers each of its commands.
 *
 * `attempt_checkout` is the owner's on/off switch for a tedi's assigned tasks.
 * It names no command: it covers file changes and commands only in the
 * checkout the runner prepared for a live Attempt of that tedi on that
 * machine, and the runner holds each command inside a sandbox. While such an
 * Attempt is live, no other grant covers that tedi's calls on that machine.
 *
 * Only a `terminal_open` grant covers live terminals: opening one and using
 * the tedi's own ones. A program in a terminal reads whatever is typed later,
 * so no command, write_tools or attempt_checkout grant ever stands in for it.
 */

import * as z from "zod";
import profileCatalog from "../assets/machine-permission-profiles.v1.json";
import {
	isMachineCommandControl,
	isMachineTerminalTool,
	isMachineTerminalUse,
	isMachineWriteTool,
	MACHINE_TOOL_NAMES,
} from "./machine-tool-names";
import {
	MachineFolderNameSchema,
	type MachineToolInput,
} from "./machine-tool-inputs";
import { MachineNameSchema } from "./machines";

/** A grant for every write tool at once, except live terminals. */
export const MACHINE_GRANT_WRITE_TOOLS = "write_tools" as const;
/** Work in the checkout of the tedi's own live Attempt, held in a sandbox. */
export const MACHINE_GRANT_ATTEMPT_CHECKOUT = "attempt_checkout" as const;
/** Lets the runner publish checked commits; never authorizes a machine tool. */
export const MACHINE_GRANT_ATTEMPT_PUBLISH = "attempt_publish" as const;
export const MACHINE_GRANT_TOOL_VALUES = [
	...MACHINE_TOOL_NAMES,
	MACHINE_GRANT_WRITE_TOOLS,
	MACHINE_GRANT_ATTEMPT_CHECKOUT,
	MACHINE_GRANT_ATTEMPT_PUBLISH,
] as const;
export const MachineGrantToolSchema = z.enum(MACHINE_GRANT_TOOL_VALUES);
export type MachineGrantTool = z.infer<typeof MachineGrantToolSchema>;
// Store isolated grants under a separate tool name so older APIs cannot use
// one as an ordinary run_command grant during a rolling release or rollback.
export const MACHINE_ISOLATED_COMMAND_GRANT = "isolated_checkout_command";
export const MACHINE_STORED_GRANT_TOOL_VALUES = [
	...MACHINE_GRANT_TOOL_VALUES,
	MACHINE_ISOLATED_COMMAND_GRANT,
] as const;
// Keep this key in the delivered input. Older runners reject unknown input
// fields instead of silently running the command with their normal rights.
export const MACHINE_CHECKOUT_ISOLATION_KEY = "runnerRequiresCheckoutIsolation";
export const MACHINE_CHECKOUT_ISOLATION = "checkout-v1";
/** The call runs only in the sandbox of the Attempt its workspace belongs to. */
export const MACHINE_ATTEMPT_ISOLATION = "attempt-v1";
/** The Attempt or the switch ended before the machine took the call. */
export const MACHINE_ATTEMPT_ISOLATION_ENDED = "attempt-ended";
/** The tools `attempt_checkout` covers. */
export const MACHINE_ATTEMPT_CHECKOUT_TOOLS: readonly string[] = [
	"run_command",
	"write_file",
	"edit_file",
	"apply_patch",
];
/** A command that carries this comment goes to the owner instead of the sandbox. */
export const MACHINE_ASK_OWNER_MARK = "# ask-owner";
/**
 * One step that runs the repository's lint gates: all of them, or one that
 * scripts/lint-repo.ts lists. A CLI test compares the names with that list.
 */
export const MACHINE_LINT_STEP =
	/^bun\s+(?:run\s+lint:repo|scripts\/(?:check-package-(?:boundaries|exports)|lint-(?:agent-names|authz|contracts|d1|db-access|demo-identities|do-jurisdiction|import-cycles|kumo|loader-sandbox|os|public-quality|remote-d1|tool-class|worker-route-authz|wrangler))\.ts)(?=\s|$)/;
/**
 * One step of a command that needs native modules: Vite+ tests, formatting or
 * the lint gates. The server lets it pass without a card and the runner runs it
 * in a container on a copy of the checkout, so both must read the same rule.
 */
export const MACHINE_CONTAINER_STEP = new RegExp(
	`^bunx\\s+vp\\s+(?:test|fmt)(?=\\s|$)|^bun\\s+run\\s+format(?::check)?(?=\\s|$)|${MACHINE_LINT_STEP.source}`,
);
const ATTEMPT_WORKSPACE =
	/^lane-([0-9a-f]{8})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{12})$/;

/** The workspace id of an Attempt's checkout; the runner makes it, never the tedi. */
export function machineAttemptWorkspace(attemptId: string): string {
	return `lane-${attemptId.toLowerCase().replaceAll("-", "")}`;
}

/** The Attempt a workspace id was made for, or undefined for any other workspace. */
export function machineWorkspaceAttempt(
	workspace: unknown,
): string | undefined {
	const parts =
		typeof workspace === "string" ? ATTEMPT_WORKSPACE.exec(workspace) : null;
	return parts ? parts.slice(1).join("-") : undefined;
}

export const MACHINE_GRANT_DEFAULT_MINUTES = 120;
export const MACHINE_GRANT_MAX_MINUTES = 30 * 24 * 60;
/** The most commands one request may grant. */
export const MACHINE_GRANT_MAX_COMMANDS = 20;

// Profiles contain exact checks or folder-bound edits, never a shell prefix.
export const machinePermissionProfiles = z
	.array(
		z
			.object({
				revision: z.string().min(1),
				name: z.string().min(1),
				requiresFolder: z.boolean(),
				commandIsolation: z.literal(MACHINE_CHECKOUT_ISOLATION).optional(),
				rules: z
					.array(
						z.discriminatedUnion("tool", [
							z.object({
								tool: z.literal("run_command"),
								command: z.string().regex(/^[a-zA-Z0-9 -]+$/),
							}),
							z.object({
								tool: z.enum(["write_file", "edit_file"]),
								command: z.null(),
							}),
						]),
					)
					.min(1)
					.max(MACHINE_GRANT_MAX_COMMANDS),
			})
			.refine(
				(profile) =>
					profile.requiresFolder ||
					(!profile.commandIsolation &&
						profile.rules.every((rule) => rule.tool === "run_command")),
			),
	)
	.parse(profileCatalog);

/** `git status` runs only that; `git status:*` also takes arguments after it. */
const MACHINE_GRANT_PREFIX_SUFFIX = ":*";
/**
 * Characters that let a command run another command, redirect or substitute.
 * A prefix grant never covers a command that holds one, so `git status:*`
 * cannot cover `git status; rm -rf ~`.
 */
const SHELL_CONTROL = /[;&|`$<>()\\\n\r]/;

export const MachineGrantCommandSchema = z
	.string()
	.trim()
	.min(1)
	.max(500)
	.refine(
		(command) => {
			const base = command.endsWith(MACHINE_GRANT_PREFIX_SUFFIX)
				? command.slice(0, -MACHINE_GRANT_PREFIX_SUFFIX.length).trim()
				: command;
			return base.length > 0 && !SHELL_CONTROL.test(base);
		},
		{
			message:
				"Give one command without ; & | ` $ < > ( ) or a line break, such as `git status` or `git status:*`",
		},
	);

export interface MachineGrantScope {
	tool: MachineGrantTool;
	command: string | null;
	folder: string | null;
}

/** The grant as one rule, such as `run_command(git status:*)`. */
export function machineGrantRule(grant: MachineGrantScope): string {
	const inside = [grant.command, grant.folder && `folder ${grant.folder}`]
		.filter(Boolean)
		.join(", ");
	return inside ? `${grant.tool}(${inside})` : grant.tool;
}

/** `&&`, `;` or a line break between the commands of a combined check. */
const COMBINED_SEPARATOR = /&&|;|\r?\n/;

/**
 * The commands of a combined check such as `pwd && git status --short`, or
 * undefined for a single command or one whose parts chain, pipe, redirect,
 * substitute or quote in any other way. A quote could hide a separator from
 * this split, so a part with one is never covered.
 */
export function machineGrantCommandParts(
	command: string,
): string[] | undefined {
	const parts = command.trim().split(COMBINED_SEPARATOR);
	if (parts.length < 2) return undefined;
	const clean = parts.map((part) => part.trim());
	return clean.every(
		(part) =>
			part.length > 0 && !SHELL_CONTROL.test(part) && !/['"]/.test(part),
	)
		? clean
		: undefined;
}

function commandCovered(pattern: string, command: string): boolean {
	const wanted = command.trim();
	if (!pattern.endsWith(MACHINE_GRANT_PREFIX_SUFFIX)) return wanted === pattern;
	const base = pattern.slice(0, -MACHINE_GRANT_PREFIX_SUFFIX.length).trim();
	if (SHELL_CONTROL.test(wanted)) return false;
	return wanted === base || wanted.startsWith(`${base} `);
}

/**
 * True when the grant covers this checked call. A command grant also covers
 * reading and stopping the tedi's own background commands. For a call on an
 * open terminal, `input.folder` is the folder that terminal was opened in.
 */
export function machineGrantCovers(
	grant: MachineGrantScope,
	tool: string,
	input: MachineToolInput,
): boolean {
	const control = isMachineCommandControl(tool);
	// The switch depends on a live Attempt, which its caller checks.
	if (
		grant.tool === MACHINE_GRANT_ATTEMPT_CHECKOUT ||
		grant.tool === MACHINE_GRANT_ATTEMPT_PUBLISH
	)
		return false;
	if (tool === "control_mac") return false;
	if (tool === "browser_tab")
		return (
			grant.tool === tool && grant.command === null && grant.folder === null
		);
	if (isMachineTerminalTool(tool))
		return (
			grant.tool === "terminal_open" &&
			grant.command === null &&
			(grant.folder === null || input.folder === grant.folder)
		);
	const toolCovered =
		grant.tool === tool ||
		(grant.tool === MACHINE_GRANT_WRITE_TOOLS && isMachineWriteTool(tool)) ||
		(grant.tool === "run_command" && control);
	if (!toolCovered) return false;
	// Reading or stopping names an earlier call; its owner is checked apart.
	if (control) return true;
	if (grant.folder !== null && input.folder !== grant.folder) return false;
	if (grant.command !== null)
		return (
			tool === "run_command" &&
			typeof input.command === "string" &&
			commandCovered(grant.command, input.command)
		);
	return true;
}

export const MachineToolGrantSchema = z.object({
	grantId: z.uuid(),
	assignmentId: z.uuid().optional(),
	profileRevision: z.string().optional(),
	machine: MachineNameSchema,
	tediId: z.string().min(1),
	tool: MachineGrantToolSchema,
	command: z.string().nullable(),
	folder: z.string().nullable(),
	/** The grant as one rule, such as `run_command(git status:*)`. */
	rule: z.string(),
	grantedBy: z.string(),
	createdAt: z.iso.datetime(),
	expiresAt: z.iso.datetime(),
	revokedAt: z.iso.datetime().nullable(),
	/** Neither revoked nor past `expiresAt`. */
	active: z.boolean(),
});
export type MachineToolGrant = z.infer<typeof MachineToolGrantSchema>;

export const ListMachineToolGrantsInputSchema = z.strictObject({
	machine: MachineNameSchema.optional().describe(
		"Only grants for this machine, named as `list_machines` returns it",
	),
	tediId: z.string().min(1).max(200).optional(),
	/** Ask only for the two current owner's switches for this exact live run. */
	publishAttempt: z
		.strictObject({
			attemptId: z.uuid(),
			workItemId: z.uuid(),
			workVersion: z.number().int().positive(),
			session: z.string().min(1).max(300),
			/**
			 * Also answer for high and critical risk Work, which the runner never
			 * publishes: with both switches on, it opens a review instead.
			 */
			forReview: z.boolean().optional(),
		})
		.optional(),
	includeInactive: z
		.boolean()
		.default(false)
		.describe("Also list expired and revoked grants of the last 7 days"),
});

export const ListMachineToolGrantsResultSchema = z.object({
	grants: z.array(MachineToolGrantSchema).max(200),
});

export const CreateMachineToolGrantInputSchema = z
	.strictObject({
		machine: MachineNameSchema.describe(
			"The machine's name, as `list_machines` returns it",
		),
		tediId: z.string().min(1).max(200),
		profileRevision: z.string().min(1).max(100).optional(),
		selectedRules: z
			.array(z.string().min(1).max(500))
			.min(1)
			.max(MACHINE_GRANT_MAX_COMMANDS)
			.optional(),
		tool: MachineGrantToolSchema.optional().describe(
			"One machine tool, write_tools for file changes and commands, terminal_open for live terminals, attempt_checkout for sandboxed work on assigned tasks, or attempt_publish to also allow the runner to publish checked everyday commits",
		),
		command: MachineGrantCommandSchema.optional().describe(
			"For run_command only: the command, such as `git status`, or `git status:*` to allow arguments after it",
		),
		commands: z
			.array(MachineGrantCommandSchema)
			.min(1)
			.max(MACHINE_GRANT_MAX_COMMANDS)
			.optional()
			.describe(
				"For run_command only, instead of command: several commands granted at once, such as [`gh:*`, `cf:*`]; each becomes its own grant",
			),
		folder: MachineFolderNameSchema.optional().describe(
			"Only calls in this approved folder",
		),
		durationMinutes: z
			.number()
			.int()
			.min(1)
			.max(MACHINE_GRANT_MAX_MINUTES)
			.default(MACHINE_GRANT_DEFAULT_MINUTES)
			.describe(
				"How long the grant lasts: two hours unless given, at most 30 days",
			),
	})
	.refine(
		(input) =>
			input.profileRevision === undefined
				? input.tool !== undefined && input.selectedRules === undefined
				: input.tool === undefined &&
					input.commands === undefined &&
					input.command === undefined,
		{ message: "Choose either a profile revision or an individual tool" },
	)
	.refine((input) => !isMachineTerminalUse(input.tool), {
		message:
			"Grant terminal_open: it covers typing into, reading and closing the tedi's own terminals",
		path: ["tool"],
	})
	.refine(
		(input) =>
			(input.command === undefined && input.commands === undefined) ||
			input.tool === "run_command",
		{
			message: "A command applies only to run_command",
			path: ["command"],
		},
	)
	.refine(
		(input) =>
			(input.tool !== MACHINE_GRANT_ATTEMPT_CHECKOUT &&
				input.tool !== MACHINE_GRANT_ATTEMPT_PUBLISH) ||
			input.folder === undefined,
		{
			message: "Assigned-task grants always use the task's own checkout",
			path: ["folder"],
		},
	)
	.refine(
		(input) => input.command === undefined || input.commands === undefined,
		{ message: "Give command or commands, not both", path: ["commands"] },
	);

export const CreateMachineToolGrantsResultSchema = z.object({
	/** One grant per command, in the order given; one grant without commands. */
	grants: z
		.array(MachineToolGrantSchema)
		.min(1)
		.max(MACHINE_GRANT_MAX_COMMANDS),
});

export const RevokeMachineToolGrantInputSchema = z.strictObject({
	grantId: z.uuid(),
	entireAssignment: z.boolean().optional(),
});
