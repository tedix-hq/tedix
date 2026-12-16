/**
 * Machines and their tool calls: a runner reports a readable machine name and
 * the tools that machine accepts; a member or a tedi queues a call for a named
 * machine; the machine's runner claims the call and returns a bounded result.
 *
 * A machine accepts the write tools (a workspace, file writes and edits,
 * commands) only when its owner switched them on in the runner's saved
 * settings on that machine. The runner then lists them in its health reports.
 */

import * as z from "zod";
import { JsonValueSchema } from "./common";
import {
	WorkstationCapabilitySchema,
	WorkstationAdapterSchema,
} from "./workstation";

/**
 * The one machine scope that lists machines, queues a read-only tool call for
 * one and reads that call's result. The tedi runtime delegates it over its
 * trusted service binding for the calling tedi, so the machine tools work
 * without the wider `mcp:work.read` and `mcp:work.write`.
 */
export const MACHINES_USE_SCOPE = "machines:use";
/**
 * Needed on top of `machines:use` when a tedi queues one of the write tools.
 * The tedi runtime delegates it like `machines:use`, and offers the write
 * tools only in a chat with a signed-in person. A run Home delegated gets
 * only the command tools.
 */
export const MACHINES_WRITE_SCOPE = "machines:write";

/** A machine counts as online while a runner on it reported health or polled this recently. */
export const MACHINE_ONLINE_WINDOW_MS = 10 * 60_000;
/** A queued call that no runner claimed in this time expires. */
export const MACHINE_TOOL_CALL_CLAIM_WINDOW_MS = 60_000;
/** Socket notices leave work pending until the machine asks for it. */
export const MACHINE_CALLS_PENDING_MESSAGE = "calls_pending";
export const MACHINE_CLAIM_CALLS_MESSAGE = "claim_calls";
/** A claimed call that has no result after this time fails. */
export const MACHINE_TOOL_CALL_ANSWER_WINDOW_MS = 120_000;
/** A finished call, with its input and result, is kept this long before it is deleted. */
export const MACHINE_FINISHED_CALL_RETENTION_MS = 30 * 24 * 60 * 60_000;
/** A cleanup may take several minutes to finish a retention pass. */
export const MACHINE_STORAGE_CLEAN_ANSWER_WINDOW_MS = 10 * 60_000;
/** A file open can wait for the person to answer a macOS folder access prompt. */
export const MACHINE_FILE_ANSWER_WINDOW_MS = 10 * 60_000;
export const MACHINE_COMMAND_DEFAULT_TIMEOUT_SECONDS = 120;
export const MACHINE_COMMAND_MAX_TIMEOUT_SECONDS = 1_800;
/** A claimed command may take its longest timeout before it counts as unanswered. */
export const MACHINE_COMMAND_ANSWER_WINDOW_MS =
	MACHINE_COMMAND_MAX_TIMEOUT_SECONDS * 1_000 +
	MACHINE_TOOL_CALL_ANSWER_WINDOW_MS;
export const MACHINE_TOOL_CALL_TIMEOUT_ERROR =
	"The machine did not answer in time";

export const MACHINE_TOOL_INPUT_MAX_CHARS = 4_000;
export const MACHINE_FILE_CONTENT_MAX_CHARS = 200_000;
/** The stored input of a file write or edit: its content plus the other fields. */
export const MACHINE_WRITE_INPUT_MAX_CHARS = 220_000;
export const MACHINE_TOOL_RESULT_MAX_CHARS = 20_000;
export const MACHINE_TOOL_ERROR_MAX_CHARS = 1_000;

export const MACHINE_IMAGE_DATA_PREFIX = "data:image/jpeg;base64,";
export function machineImageData(result: string): string | undefined {
	if (
		result.length > MACHINE_TOOL_RESULT_MAX_CHARS ||
		!result.startsWith(MACHINE_IMAGE_DATA_PREFIX)
	)
		return;
	const data = result.slice(MACHINE_IMAGE_DATA_PREFIX.length);
	if (data.length % 4 === 0 && /^\/9j\/[A-Za-z0-9+/]+={0,2}$/.test(data))
		return data;
}

export const MACHINE_READ_TOOL_NAMES = [
	"read_file",
	"search_code",
	"find_files",
	"list_commits",
	"read_commit",
	"read_ci_runs",
	"read_ci_job_log",
	"read_runner_state",
	"read_health",
	"read_deployed_commits",
	"read_ship_owed",
	"read_storage",
	"dispatch_work_item",
] as const;
/**
 * Read tools that reach the home folder of the machine's owner, outside the
 * repository. A machine lists them only when its owner switched the write
 * tools on, and a tedi may use them only for a signed-in person.
 */
export const MACHINE_HOME_TOOL_NAMES = ["list_folder", "read_image"] as const;
/** Tools that change a workspace on the machine or run a command on it. */
export const MACHINE_WRITE_TOOL_NAMES = [
	"open_workspace",
	"close_workspace",
	"clean_storage",
	"write_file",
	"edit_file",
	"apply_patch",
	"push_branch",
	"run_command",
	"read_command_output",
	"stop_command",
] as const;
export const MACHINE_TOOL_NAMES = [
	...MACHINE_READ_TOOL_NAMES,
	...MACHINE_HOME_TOOL_NAMES,
	...MACHINE_WRITE_TOOL_NAMES,
] as const;
export const MachineToolNameSchema = z.enum(MACHINE_TOOL_NAMES);
export type MachineToolName = z.infer<typeof MachineToolNameSchema>;

/**
 * A chat turn answered by the signed-in coding agent on the sender's own
 * machine, while the organization has Tedix credits off. Only Tedix queues
 * it, for the person who sent the turn; agents and tedis cannot call it, so
 * it is not one of {@link MACHINE_TOOL_NAMES}.
 */
export const MACHINE_CHAT_TURN_TOOL = "run_chat_turn" as const;
export const MACHINE_LOCAL_CHAT_TURN_TOOL = "run_local_chat_turn" as const;
export function isMachineChatTurn(tool: string): boolean {
	return (
		tool === MACHINE_CHAT_TURN_TOOL || tool === MACHINE_LOCAL_CHAT_TURN_TOOL
	);
}
/** Every tool a queued call may name: the agent tools and the chat turn. */
export const MACHINE_STORED_TOOL_NAMES = [
	...MACHINE_TOOL_NAMES,
	MACHINE_CHAT_TURN_TOOL,
	MACHINE_LOCAL_CHAT_TURN_TOOL,
] as const;
export const StoredMachineToolNameSchema = z.enum(MACHINE_STORED_TOOL_NAMES);
export type StoredMachineToolName = z.infer<typeof StoredMachineToolNameSchema>;
/** A chat turn waits this long for the person's machine to come online. */
export const MACHINE_CHAT_TURN_CLAIM_WINDOW_MS = 30 * 60_000;
/** A claimed chat turn may take this long to answer. */
export const MACHINE_CHAT_TURN_ANSWER_WINDOW_MS = 10 * 60_000;
/** The transcript and instructions a chat turn sends to the machine. */
export const MACHINE_CHAT_TURN_PROMPT_MAX_CHARS = 200_000;

/** How long a queued call waits for a runner to claim it. */
export function machineCallClaimWindowMs(tool: StoredMachineToolName) {
	return isMachineChatTurn(tool)
		? MACHINE_CHAT_TURN_CLAIM_WINDOW_MS
		: MACHINE_TOOL_CALL_CLAIM_WINDOW_MS;
}
export const HOME_MACHINE_WRITE_ACTION = "machine.home_write";
export const HOME_MACHINE_WRITE_TOOLS = [
	"clean_storage",
	"write_file",
	"edit_file",
	"apply_patch",
	"run_command",
	"push_branch",
] as const;
export type HomeMachineWriteTool = (typeof HOME_MACHINE_WRITE_TOOLS)[number];
export function needsMachineWriteApproval(
	tool: string,
): tool is HomeMachineWriteTool {
	return (HOME_MACHINE_WRITE_TOOLS as readonly string[]).includes(tool);
}

export function isMachineWriteTool(tool: string): boolean {
	return (MACHINE_WRITE_TOOL_NAMES as readonly string[]).includes(tool);
}
export function isMachineCommandControl(
	tool: unknown,
): tool is "read_command_output" | "stop_command" {
	return tool === "read_command_output" || tool === "stop_command";
}
/** A path under the owner's home folder, written from `~`: `~/Downloads`. */
export function isMachineHomePath(path: string): boolean {
	return path === "~" || path.startsWith("~/");
}
/**
 * True for a call that reaches past the repository: a write tool, or a read
 * under the owner's home folder. A tedi makes such a call only in a chat with
 * a signed-in person.
 */
export function machineCallNeedsPerson(tool: string, input: unknown): boolean {
	if (isMachineWriteTool(tool)) return true;
	if ((MACHINE_HOME_TOOL_NAMES as readonly string[]).includes(tool))
		return true;
	const file =
		tool === "read_file" && typeof input === "object" && input !== null
			? (input as { path?: unknown; folder?: unknown })
			: undefined;
	return (
		typeof file?.folder === "string" ||
		(typeof file?.path === "string" && isMachineHomePath(file.path))
	);
}

export const MACHINE_TOOL_CALL_STATUS_VALUES = [
	"pending",
	"claimed",
	"done",
	"failed",
	"expired",
] as const;
export const MachineToolCallStatusSchema = z.enum(
	MACHINE_TOOL_CALL_STATUS_VALUES,
);
export type MachineToolCallStatus = z.infer<typeof MachineToolCallStatusSchema>;

/**
 * The readable name a runner reports for its machine. The pattern is published
 * in the tool's JSON schema, where readers compile it without the `u` flag, so
 * it lists the control characters as code points instead of `\p{Cc}`.
 */
export const MachineNameSchema = z
	.string()
	.trim()
	.min(1)
	.max(100)
	.regex(
		/^[^\u0000-\u001f\u007f-\u009f]+$/,
		"A machine name cannot hold control characters",
	);

/** What a health report may list; names this server does not know are ignored on read. */
export const ReportedMachineToolsSchema = z
	.array(z.string().trim().min(1).max(64))
	.max(32);

/**
 * A path inside the repository: relative, forward slashes, no `..` segment.
 * The runner resolves it again inside its own checkout and refuses a symlink
 * that leaves it.
 */
export const RepositoryPathSchema = z
	.string()
	.min(1)
	.max(1_000)
	.refine(
		(path) =>
			!path.startsWith("/") &&
			!path.startsWith("~") &&
			!/^[A-Za-z]:/.test(path) &&
			!/[\\\p{Cc}]/u.test(path) &&
			!path.split("/").includes(".."),
		{ message: "Use a path inside the repository, without `..`" },
	);

const cleanPath = (path: string) =>
	!/[\\\p{Cc}]/u.test(path) && !path.split("/").includes("..");
/**
 * Hidden entries at the top of a home folder hold settings and sign-ins
 * (`~/.ssh`, `~/.aws`, `~/.config`). The machine refuses them and more; the
 * server refuses these before a call is queued.
 */
const HOME_PATH_HINT =
	"a path under the home folder is written from ~, such as ~/Downloads, without `..`; hidden folders at the top of the home folder are not read";
const homePath = (path: string) =>
	isMachineHomePath(path) && cleanPath(path) && !/^~\/+\./.test(path);

/**
 * A folder or file under the home folder of the machine's owner, written from
 * `~`, such as `~/Downloads`. The machine resolves it, follows links, and
 * refuses anything outside the home folder and the places that hold credentials.
 */
const HomePathSchema = z
	.string({ error: "Give a path such as ~/Downloads" })
	.min(1)
	.max(1_000)
	.refine(homePath, { message: `Not readable: ${HOME_PATH_HINT}` });

/** A file in the repository, or a file under the owner's home folder. */
const ReadFilePathSchema = z
	.string({ error: "Give the file's path" })
	.min(1)
	.max(1_000)
	.refine(
		(path) =>
			path.startsWith("~")
				? homePath(path)
				: cleanPath(path) && !path.startsWith("/") && !/^[A-Za-z]:/.test(path),
		{
			message: `Use a path inside the repository, without \`..\`. Outside the repository, ${HOME_PATH_HINT}`,
		},
	);

const CommitShaSchema = z
	.string()
	.regex(/^[0-9a-fA-F]{7,40}$/, "Use 7 to 40 hexadecimal characters");

/**
 * A workspace is a checkout of the repository that the machine's runner made
 * for the caller with `open_workspace`, apart from every other checkout.
 */
const WorkspaceIdSchema = z
	.string({ error: "Give the workspace id open_workspace returned" })
	.regex(/^[a-z0-9][a-z0-9-]{0,63}$/, "Use the id open_workspace returned");

export const MachineFolderNameSchema = z
	.string()
	.regex(/^[a-z0-9][a-z0-9-]{0,39}$/, "Use the approved folder's name");

const fileLocation = {
	workspace: WorkspaceIdSchema.optional(),
	folder: MachineFolderNameSchema.optional(),
};
const oneWriteLocation = (input: { workspace?: string; folder?: string }) =>
	(input.workspace === undefined) !== (input.folder === undefined);
const writeLocationMessage =
	"Give either a workspace id or an approved folder name";

export const MACHINE_READ_FILE_MAX_LINES = 400;

const MachineChatTurnSchema = z.strictObject({
	system: z.string().max(MACHINE_CHAT_TURN_PROMPT_MAX_CHARS),
	prompt: z.string().min(1).max(MACHINE_CHAT_TURN_PROMPT_MAX_CHARS),
});
export const LocalChatServerSchema = z.enum(["lmstudio", "ollama"]);

export const MACHINE_TOOL_INPUT_SCHEMAS = {
	read_file: z
		.strictObject({
			path: ReadFilePathSchema,
			startLine: z.number().int().min(1).max(10_000_000).optional(),
			endLine: z.number().int().min(1).max(10_000_000).optional(),
			/** Read the file as it is in this workspace, not on the main branch. */
			...fileLocation,
		})
		.refine(
			(input) =>
				input.folder === undefined
					? input.workspace === undefined || !isMachineHomePath(input.path)
					: input.workspace === undefined && !isMachineHomePath(input.path),
			{
				message:
					"Give one file location. A path under the home folder takes no workspace or approved folder name",
			},
		)
		.refine(
			(input) =>
				input.endLine === undefined ||
				(input.endLine >= (input.startLine ?? 1) &&
					input.endLine - (input.startLine ?? 1) < MACHINE_READ_FILE_MAX_LINES),
			{
				message: `Read at most ${MACHINE_READ_FILE_MAX_LINES} lines per call, with endLine at or after startLine`,
			},
		),
	search_code: z.strictObject({
		pattern: z
			.string()
			.min(1)
			.max(500)
			.regex(/^[^\n\r\0]+$/, "Use a pattern on one line"),
		pathPrefix: RepositoryPathSchema.optional(),
		maxResults: z.number().int().min(1).max(200).optional(),
		/** Search the files as they are in this workspace. */
		workspace: WorkspaceIdSchema.optional(),
	}),
	find_files: z.strictObject({
		pattern: z
			.string()
			.min(1)
			.max(500)
			.regex(
				/^[^/\\\u0000-\u001f\u007f-\u009f]+$/,
				"Use a glob for the file name without a path",
			),
		pathPrefix: RepositoryPathSchema.optional(),
		maxResults: z.number().int().min(1).max(200).optional(),
		workspace: WorkspaceIdSchema.optional(),
	}),
	list_commits: z.strictObject({
		path: RepositoryPathSchema.optional(),
		limit: z.number().int().min(1).max(100).optional(),
		baseSha: CommitShaSchema.optional().describe(
			"Exclude this commit and all its ancestors. Use the release commit for changes since a release.",
		),
		headSha: CommitShaSchema.optional().describe(
			"End the range at this commit. Defaults to main as the machine sees it.",
		),
	}),
	read_commit: z.strictObject({ sha: CommitShaSchema }),
	read_ci_runs: z.strictObject({
		sha: CommitShaSchema.optional(),
		limit: z.number().int().min(1).max(20).optional(),
	}),
	read_ci_job_log: z.strictObject({
		jobId: z.string().regex(/^\d{1,20}$/, "Use the job's number"),
		contains: z.string().trim().min(1).max(200).optional(),
	}),
	read_runner_state: z.strictObject({
		/** How far back the run counts and failures reach; 30 when omitted. */
		minutes: z.number().int().min(1).max(120).optional(),
		/** One dispatcher event name to count in the window, such as disk-low, with its top reasons. */
		event: z
			.string()
			.regex(/^[a-z][a-z0-9-]{0,63}$/, "Use a dispatcher event name")
			.optional(),
		/** Literal text to find in the window's dispatcher.log and supervisor.log lines. */
		needle: z.string().trim().min(1).max(200).optional(),
	}),
	read_health: z.strictObject({}),
	read_deployed_commits: z.strictObject({}),
	read_ship_owed: z.strictObject({}),
	read_storage: z.strictObject({}),
	clean_storage: z.strictObject({}),
	list_folder: z.strictObject({ path: HomePathSchema }),
	read_image: z.strictObject({ path: HomePathSchema }),
	dispatch_work_item: z.strictObject({
		workItemId: z.uuid().transform((id) => id.toLowerCase()),
		projectId: z.uuid(),
		executor: z.enum([
			"codex",
			"claude-code",
			"cursor",
			"antigravity",
			"t3",
			"any-local",
		]),
	}),
	open_workspace: z.strictObject({
		name: z
			.string()
			.regex(/^[a-z0-9][a-z0-9-]{0,39}$/, "Use lowercase letters, digits and -")
			.optional(),
		/** A commit, branch or tag to start from; the main branch when omitted. */
		base: z
			.string()
			.regex(/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/, "Use a commit or a branch")
			.optional(),
	}),
	close_workspace: z.strictObject({ workspace: WorkspaceIdSchema }),
	write_file: z
		.strictObject({
			...fileLocation,
			path: RepositoryPathSchema,
			content: z.string().max(MACHINE_FILE_CONTENT_MAX_CHARS),
		})
		.refine(oneWriteLocation, writeLocationMessage),
	edit_file: z
		.strictObject({
			...fileLocation,
			path: RepositoryPathSchema,
			oldText: z
				.string()
				.min(1)
				.max(MACHINE_FILE_CONTENT_MAX_CHARS / 2),
			newText: z.string().max(MACHINE_FILE_CONTENT_MAX_CHARS / 2),
			replaceAll: z.boolean().optional(),
		})
		.refine(oneWriteLocation, writeLocationMessage),
	apply_patch: z.strictObject({
		workspace: WorkspaceIdSchema,
		patch: z.string().min(1).max(MACHINE_FILE_CONTENT_MAX_CHARS),
	}),
	push_branch: z
		.strictObject({
			...fileLocation,
			commit: z.string().regex(/^[0-9a-f]{40}$/, "Give the full commit SHA"),
			branch: z
				.string()
				.regex(/^[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$/, "Give a branch name")
				.refine(
					(branch) => !["main", "master", "HEAD"].includes(branch),
					"Give a separate branch",
				),
			remote: z
				.string()
				.max(500)
				.regex(
					/^(?:https:\/\/[\w.-]+(?::\d+)?\/[^?#\s]+|(?:ssh:\/\/)?[\w.-]+@[\w.-]+[:/][^?#\s]+|\/[^\u0000-\u001f\u007f-\u009f]+)$/,
					"Give the origin push URL without credentials",
				),
		})
		.refine(oneWriteLocation, writeLocationMessage),
	run_command: z
		.strictObject({
			...fileLocation,
			command: z
				.string()
				.min(1)
				.max(3_500)
				.regex(/^[^\0]+$/, "A command cannot hold a null character"),
			background: z.boolean().optional(),
			timeoutSeconds: z
				.number()
				.int()
				.min(1)
				.max(MACHINE_COMMAND_MAX_TIMEOUT_SECONDS)
				.optional(),
		})
		.refine(
			(input) => !(input.workspace && input.folder),
			writeLocationMessage,
		),
	read_command_output: z.strictObject({ callId: z.uuid() }),
	stop_command: z.strictObject({ callId: z.uuid() }),
	run_chat_turn: MachineChatTurnSchema,
	run_local_chat_turn: MachineChatTurnSchema.extend({
		server: LocalChatServerSchema,
		model: z.string().min(1).max(300),
	}),
} as const satisfies Record<StoredMachineToolName, z.ZodType>;

export type MachineToolInput = Record<string, string | number | boolean>;

/**
 * Check one tool's input. The server runs this before it queues a call and the
 * runner runs it again before it executes one.
 */
export function parseMachineToolInput(
	tool: StoredMachineToolName,
	input: unknown,
): { ok: true; input: MachineToolInput } | { ok: false; message: string } {
	const parsed = MACHINE_TOOL_INPUT_SCHEMAS[tool].safeParse(input ?? {});
	if (!parsed.success)
		return {
			ok: false,
			message: parsed.error.issues
				.map((issue) => {
					const field = issue.path.join(".");
					if (field && /received undefined$/.test(issue.message))
						return `${field} is missing`;
					return field ? `${field}: ${issue.message}` : issue.message;
				})
				.join("; ")
				.slice(0, 500),
		};
	const maxChars =
		tool === "write_file" || tool === "edit_file" || tool === "apply_patch"
			? MACHINE_WRITE_INPUT_MAX_CHARS
			: tool === MACHINE_CHAT_TURN_TOOL
				? MACHINE_WRITE_INPUT_MAX_CHARS
				: MACHINE_TOOL_INPUT_MAX_CHARS;
	if (JSON.stringify(parsed.data).length > maxChars)
		return { ok: false, message: "The input is too long" };
	return { ok: true, input: parsed.data as MachineToolInput };
}

/** A device key: handed out once when a Mac is linked, never shown again. */
export const MACHINE_DEVICE_KEY_PREFIX = "tdxdev_";
export const MachineDeviceKeySchema = z
	.string()
	.regex(/^tdxdev_[A-Za-z0-9_-]{43}$/, "Not a device key");
/** The claim of a linked Mac whose device was revoked starts with this. */
export const MACHINE_DEVICE_REVOKED_MESSAGE = "This Mac's link was revoked";

/** Who linked a Mac, and when. */
export const MachineDeviceLinkSchema = z.object({
	deviceId: z.uuid(),
	linkedBy: z.object({
		userId: z.string().min(1).max(200),
		name: z.string().max(200).nullable(),
	}),
	linkedAt: z.iso.datetime(),
});

/** A Mac linked to the organization from the signed-in Desktop app. */
export const MachineDeviceSchema = MachineDeviceLinkSchema.extend({
	name: MachineNameSchema,
	lastSeenAt: z.iso.datetime().nullable(),
	/** The caller may revoke it: they linked it, or they are an owner or admin. */
	canRevoke: z.boolean(),
});
export type MachineDevice = z.infer<typeof MachineDeviceSchema>;

export const ListMachineDevicesResultSchema = z.object({
	devices: z.array(MachineDeviceSchema).max(500),
});

export const LinkMachineDeviceInputSchema = z.object({
	name: MachineNameSchema.describe(
		"The Mac's name. A name another linked Mac uses gets a number added",
	),
});

export const LinkMachineDeviceResultSchema = z.object({
	organizationId: z.string().min(1).max(200),
	device: MachineDeviceSchema,
	/** Shown only in this answer; the runner sends it with every claim. */
	key: MachineDeviceKeySchema,
});

export const RevokeMachineDeviceInputSchema = z.object({
	deviceId: z.uuid(),
});

export const RevokeMachineDeviceResultSchema = z.object({
	deviceId: z.uuid(),
	revokedAt: z.iso.datetime(),
});

export const MachineSchema = z.object({
	machineName: MachineNameSchema,
	/** Present for a Mac linked from the Desktop app. */
	device: MachineDeviceLinkSchema.optional(),
	/** The agents this machine's runners start, such as `codex`. */
	executors: z.array(z.string().min(1).max(64)).max(100),
	lastSeenAt: z.iso.datetime(),
	/** Null until runners report their version. */
	cliVersion: z.string().min(1).max(64).nullable(),
	machineTools: z
		.array(StoredMachineToolNameSchema)
		.max(MACHINE_STORED_TOOL_NAMES.length),
	online: z.boolean(),
});
export type Machine = z.infer<typeof MachineSchema>;

export const ListMachinesResultSchema = z.object({
	machines: z.array(MachineSchema),
});

const MachineToolCallIdSchema = z.uuid();

export const RequestMachineToolCallInputSchema = z.object({
	commandChat: z
		.string()
		.min(1)
		.max(500)
		.optional()
		.describe(
			"A name for this chat or session. run_command calls that share it start in the folder the previous command ended in",
		),
	replyConversationId: z
		.string()
		.min(1)
		.max(500)
		.optional()
		.describe(
			"For a tedi's background run_command: the conversation where the tedi is woken once when the command ends",
		),
	machine: MachineNameSchema.describe(
		"The machine's name, as `list_machines` returns it",
	),
	tool: MachineToolNameSchema,
	input: z
		.record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
		.default({})
		.describe(
			"The tool's input: read_file {path, startLine?, endLine?, workspace?, folder?}; search_code {pattern, pathPrefix?, maxResults?, workspace?}; find_files {pattern, pathPrefix?, maxResults?, workspace?} matches a filename glob; list_commits {path?, limit?, baseSha?, headSha?} lists commits reachable from head (main by default) excluding base and its ancestors; read_commit {sha}; read_ci_runs {sha?, limit?}; read_ci_job_log {jobId, contains?}; read_runner_state {minutes?, event?, needle?} counts runs routed, admitted, settled and failed with failure reasons, and every dispatcher event by type (event names one to count with its top reasons, such as skipped or disk-low; needle returns up to 50 newest dispatcher.log and supervisor.log lines in the window containing that text); read_health {} reads load, free memory, swap and free disk; read_deployed_commits {} compares the api, mcp and os deployed commits with main; read_ship_owed {} counts each Ship surface's owed commits from its deployed commit to main over the surface's paths; read_storage {} reports Tedix disk use by area and run folders by state with bytes; dispatch_work_item {workItemId, projectId, executor} wakes the runner to check one Work Item. On a machine that accepts the write tools: clean_storage {} runs the Tedix retention pass; list_folder {path} lists a folder under the owner's home folder, such as ~/Downloads, and read_file also takes such a path; read_image {path} previews a Mac image under the owner's home folder; open_workspace {name?, base?}; close_workspace {workspace}; write_file {workspace?, folder?, path, content}; edit_file {workspace?, folder?, path, oldText, newText, replaceAll?}; apply_patch {workspace, patch} applies a unified Git diff; run_command {command, workspace?, folder?, timeoutSeconds?, background?} runs in the home folder unless a workspace or approved folder is given; read_command_output {callId} and stop_command {callId} take the original command's call ID. A tedi needs approval for push_branch {workspace?, folder?, commit, branch, remote}.",
		),
});

export const RequestMachineToolCallResultSchema = z.object({
	callId: MachineToolCallIdSchema,
	status: MachineToolCallStatusSchema,
	approvalRequestId: z.uuid().optional(),
});

export const ReadMachineToolCallInputSchema = z.object({
	callId: MachineToolCallIdSchema,
});

export const MachineToolCallSchema = z.object({
	callId: MachineToolCallIdSchema,
	machine: MachineNameSchema,
	tool: StoredMachineToolNameSchema,
	status: MachineToolCallStatusSchema,
	result: z.string().max(MACHINE_TOOL_RESULT_MAX_CHARS).optional(),
	error: z.string().max(MACHINE_TOOL_ERROR_MAX_CHARS).optional(),
	createdAt: z.iso.datetime(),
	queueWaitMs: z.number().int().nonnegative().optional(),
	finishedAt: z.iso.datetime().optional(),
});
export type MachineToolCall = z.infer<typeof MachineToolCallSchema>;

/**
 * The runner cuts a result to the stored bound before it sends it. The server
 * accepts a little more and cuts again, so a note the runner adds after
 * cutting can never make a whole claim fail.
 */
export const MachineToolCallOutcomeSchema = z.object({
	callId: MachineToolCallIdSchema,
	ok: z.boolean(),
	/** Full text so far, for a claimed local chat call. */
	partial: z.literal(true).optional(),
	result: z
		.string()
		.max(MACHINE_TOOL_RESULT_MAX_CHARS + 1_000)
		.optional(),
	error: z
		.string()
		.max(MACHINE_TOOL_ERROR_MAX_CHARS + 1_000)
		.optional(),
});

export const ClaimMachineToolCallsInputSchema = z.object({
	reporterId: z.string().trim().min(1).max(128),
	machineName: MachineNameSchema,
	/** A linked Mac's device and key; a linked Mac's calls are claimed only with them. */
	device: z.object({ id: z.uuid(), key: MachineDeviceKeySchema }).optional(),
	limit: z.number().int().min(1).max(10),
	results: z.array(MachineToolCallOutcomeSchema).max(20).optional(),
});

export const MachineToolRequesterSchema = z.object({
	type: z.enum(["user", "tedi"]),
	id: z.string().min(1).max(200),
});

export const ClaimMachineToolCallsResultSchema = z.object({
	calls: z
		.array(
			z.object({
				callId: MachineToolCallIdSchema,
				tool: StoredMachineToolNameSchema,
				commandSession: z
					.string()
					.regex(/^[a-f0-9]{64}$/)
					.optional(),
				input: z.record(
					z.string(),
					z.union([z.string(), z.number(), z.boolean()]),
				),
				/** Who asked, so the machine's own record can name them. */
				requestedBy: MachineToolRequesterSchema.optional(),
			}),
		)
		.max(10),
	/**
	 * Present when the server can hold an open connection to the machine: where
	 * to open it and the ticket that opens it, valid for a minute. Over the
	 * connection calls arrive at once; without it the machine keeps polling.
	 */
	connection: z
		.object({
			url: z.string().max(500),
			ticket: z.string().max(2_000),
			expiresAt: z.iso.datetime(),
		})
		.optional(),
});

/** A list of machine tool calls reaches this far back when no start is given. */
export const MACHINE_TOOL_CALL_LIST_DEFAULT_RANGE_MS = 24 * 60 * 60_000;
/** The longest time range one list of machine tool calls may cover. */
export const MACHINE_TOOL_CALL_LIST_MAX_RANGE_MS = 7 * 24 * 60 * 60_000;

const MachineToolCallListTimestampSchema = z.iso
	.datetime({ offset: true })
	.transform((value) => new Date(value).toISOString());

/** Where the next page starts: the last call of this page. */
export const MachineToolCallListCursorSchema = z.strictObject({
	at: z.iso.datetime(),
	id: MachineToolCallIdSchema,
});

export const ListMachineToolCallsInputSchema = z.strictObject({
	machine: MachineNameSchema.optional().describe(
		"Only calls for this machine, named exactly as `list_machines` returns it",
	),
	from: MachineToolCallListTimestampSchema.optional().describe(
		"Inclusive start of the time the calls were made; defaults to 24 hours before `until`",
	),
	until: MachineToolCallListTimestampSchema.optional().describe(
		"Exclusive end of the time the calls were made; defaults to now. The range may cover at most 7 days",
	),
	writesOnly: z
		.boolean()
		.default(true)
		.describe(
			"Only calls that change a workspace or run a command (the default); false includes the read tools",
		),
	order: z.enum(["oldest", "newest"]).default("oldest"),
	cursor: MachineToolCallListCursorSchema.optional().describe(
		"nextCursor from the previous page; keep the same machine, range, writesOnly and order",
	),
	limit: z.number().int().min(1).max(100).default(50),
});

export const ListedMachineToolCallSchema = z.object({
	callId: MachineToolCallIdSchema,
	machine: z.string(),
	tool: StoredMachineToolNameSchema,
	/**
	 * The checked input exactly as it was stored for the machine; empty for a
	 * chat turn, whose conversation only its sender reads.
	 */
	input: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
	status: MachineToolCallStatusSchema,
	requestedBy: z.object({
		type: z.enum(["user", "tedi"]),
		id: z.string(),
	}),
	createdAt: z.iso.datetime(),
	claimedAt: z.iso.datetime().optional(),
	finishedAt: z.iso.datetime().optional(),
	error: z.string().max(MACHINE_TOOL_ERROR_MAX_CHARS).optional(),
	/** The length of the stored result; the result itself is never listed. */
	resultChars: z.number().int().nonnegative().optional(),
});
export type ListedMachineToolCall = z.infer<typeof ListedMachineToolCallSchema>;

export const ListMachineToolCallsResultSchema = z.object({
	from: z.iso.datetime(),
	until: z.iso.datetime(),
	calls: z.array(ListedMachineToolCallSchema).max(100),
	nextCursor: MachineToolCallListCursorSchema.nullable(),
});

/**
 * An exported copy of a pilot organization's machine queue, workstation lease
 * payloads and connection lease epochs. It carries tool results, so only an
 * owner or admin may export or restore it.
 */
export const MachineStateSnapshotSchema = z.object({
	orgId: z.string().min(1),
	calls: z.array(
		z.object({
			id: z.string().min(1),
			machineName: z.string().min(1),
			tool: StoredMachineToolNameSchema,
			input: z.string(),
			requestedByType: z.enum(["user", "tedi"]),
			requestedById: z.string().min(1),
			status: z.enum(["pending", "claimed", "done", "failed", "expired"]),
			result: z.string().nullable(),
			error: z.string().nullable(),
			claimedByReporterId: z.string().nullable(),
			createdAt: z.string(),
			claimedAt: z.string().nullable(),
			finishedAt: z.string().nullable(),
			expiresAt: z.string(),
		}),
	),
	leasePayloadRevisions: z
		.array(
			z.object({
				leaseId: z.string().min(1),
				revision: z.uuid(),
				approvalIds: z.array(z.string()),
				artifactRefs: z.array(z.string()),
				capabilities: z.array(WorkstationCapabilitySchema),
				adapters: z.array(WorkstationAdapterSchema),
				metadata: z.record(z.string(), JsonValueSchema),
			}),
		)
		.optional(),
	leasePayloads: z.array(
		z.object({
			leaseId: z.string().min(1),
			workItemId: z.string().nullable(),
			attemptId: z.string().nullable(),
			status: z.string(),
			payload: z.string(),
			updatedAt: z.string(),
		}),
	),
	connectionLeases: z.array(
		z.object({
			machineName: z.string().min(1),
			epoch: z.number().int().nonnegative(),
			reporterId: z.string().min(1),
			openedAt: z.number().int().nonnegative(),
		}),
	),
});
export type MachineStateSnapshot = z.infer<typeof MachineStateSnapshotSchema>;

export const RestoreMachineStateInputSchema = z.object({
	/** Names this restore; sending it again changes nothing. */
	restoreId: z.string().min(1).max(100),
	snapshot: MachineStateSnapshotSchema,
});

export const RestoreMachineStateResultSchema = z.object({
	calls: z.number().int(),
	leasePayloads: z.number().int(),
	connectionLeases: z.number().int(),
	replayed: z.boolean(),
});
