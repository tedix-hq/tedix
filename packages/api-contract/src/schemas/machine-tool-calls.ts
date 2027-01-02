import * as z from "zod";
import {
	MACHINE_BROWSER_PICTURE_MAX_CHARS,
	MACHINE_CHAT_FILES_MAX_BYTES,
	MACHINE_TOOL_ERROR_MAX_CHARS,
	MACHINE_TOOL_RESULT_MAX_CHARS,
} from "./machine-constants";
import { BrowserAccessSchema, BrowserCallSchema } from "./machine-tool-inputs";
import {
	MachineToolNameSchema,
	StoredMachineToolNameSchema,
} from "./machine-tool-names";
import { MachineDeviceKeySchema, MachineNameSchema } from "./machines";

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
			"For a tedi's background run_command or run_review: the conversation where the tedi is woken once when it ends",
		),
	machine: MachineNameSchema.describe(
		"The machine's name, as `list_machines` returns it",
	),
	tool: MachineToolNameSchema,
	input: z
		.record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
		.default({})
		.describe(
			"The tool's input: read_file {path, startLine?, endLine?, workspace?, folder?}; search_code {pattern, pathPrefix?, maxResults?, workspace?}; find_files {pattern, pathPrefix?, maxResults?, workspace?} matches a filename glob; list_commits {path?, limit?, baseSha?, headSha?} lists commits reachable from head (main by default) excluding base and its ancestors; read_commit {sha}; read_ci_runs {sha?, limit?}; read_ci_job_log {jobId, contains?}; read_runner_state {minutes?, event?, needle?} reports its UTC observation time, window start and end, pause state and CLI version, counts runs routed, admitted, settled and failed and requests held in the window with failure reasons, apart from runs held now (an unreadable count says unavailable), and every dispatcher event by type (event names one to count with its top reasons, such as skipped or disk-low; needle returns up to 50 newest dispatcher.log and supervisor.log lines in the window containing that text); read_health {} reads load, free memory, swap and free disk; read_deployed_commits {} compares the api, mcp and os deployed commits with main; read_ship_owed {} counts each Ship surface's owed commits from its deployed commit to main over the surface's paths; read_desktop_nightly_diff {} reports exact Desktop path changes since published Nightly, with source SHA, sampled main SHA and UTC cutoff; read_storage {} reports Tedix disk use by area and run folders by state with bytes; dispatch_work_item {workItemId, projectId, executor} wakes the runner to check one Work Item. On a machine that accepts the write tools: run_review {question, material} asks a model with no tools for an independent opinion on material passed as data; clean_storage {} runs the Tedix retention pass; list_folder {path} lists a folder under the owner's home folder, such as ~/Downloads, and read_file also takes such a path; read_image {path} previews a Mac image under the owner's home folder; open_workspace {name?, base?}; close_workspace {workspace}; write_file {workspace?, folder?, path, content}; edit_file {workspace?, folder?, path, oldText, newText, replaceAll?}; apply_patch {workspace, patch} applies a unified Git diff; run_command {command, workspace?, folder?, timeoutSeconds?, background?} runs in the home folder unless a workspace or approved folder is given; read_command_output {callId} and stop_command {callId} take the original command's call ID; terminal_open {command?, workspace?, folder?} opens a terminal on a Mac that stays open between calls and returns its id, also after the runner restarts; terminal_write {terminal, text} types whole lines and presses Enter after each, terminal_write {terminal, key} presses ctrl_c or ctrl_d; terminal_read {terminal, offset?, waitSeconds?} returns output from an offset and the next offset; terminal_close {terminal}. Only the one who opened a terminal can use it. A tedi needs approval for push_branch {workspace?, folder?, commit, branch, remote}.",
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

const browserPictureResult = z
	.string()
	.max(MACHINE_BROWSER_PICTURE_MAX_CHARS)
	.refine(
		(result) => !!machineImageData(result, MACHINE_BROWSER_PICTURE_MAX_CHARS),
	);

export const MachineToolCallSchema = z
	.object({
		callId: MachineToolCallIdSchema,
		machine: MachineNameSchema,
		tool: StoredMachineToolNameSchema,
		status: MachineToolCallStatusSchema,
		result: z
			.union([
				z.string().max(MACHINE_TOOL_RESULT_MAX_CHARS),
				browserPictureResult,
			])
			.optional(),
		error: z.string().max(MACHINE_TOOL_ERROR_MAX_CHARS).optional(),
		createdAt: z.iso.datetime(),
		queueWaitMs: z.number().int().nonnegative().optional(),
		finishedAt: z.iso.datetime().optional(),
	})
	.refine(
		(call) =>
			call.result === undefined ||
			call.result.length <= MACHINE_TOOL_RESULT_MAX_CHARS ||
			(call.status === "done" && call.tool === "browser_tab"),
		"Only a completed browser picture can exceed the text limit",
	);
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
		.union([
			z.string().max(MACHINE_TOOL_RESULT_MAX_CHARS + 1_000),
			browserPictureResult,
		])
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
	/** The terminals open on the machine, by the call that opened each. */
	terminals: z.array(MachineToolCallIdSchema).max(50).optional(),
	/** Calls the machine took but has not started; asked again before they start. */
	recheck: z.array(MachineToolCallIdSchema).max(10).optional(),
});

export const SharedBrowserChatSchema = z.strictObject({
	chat: z.string().regex(/^[a-f0-9]{64}$/),
	tedi: z.string().min(1).max(200),
});

export const SharedBrowserTabsSchema = z.strictObject({
	tabs: z.array(z.uuid()).min(1).max(100),
});

export const ClaimSharedBrowserCallsInputSchema =
	ClaimMachineToolCallsInputSchema.pick({
		reporterId: true,
		machineName: true,
		limit: true,
		results: true,
	}).extend({
		share: SharedBrowserChatSchema.extend(SharedBrowserTabsSchema.shape),
		/** Get a ticket without taking calls off the queue. */
		connectOnly: z.literal(true).optional(),
	});

export const ChatFileMimeTypeSchema = z.enum([
	"image/png",
	"image/jpeg",
	"image/webp",
	"application/pdf",
]);
/** A stored workspace file that goes along with a chat reply. */
export const RunnerChatFileSchema = z.strictObject({
	resourceId: z.uuid(),
	name: z.string().min(1).max(300),
	mimeType: ChatFileMimeTypeSchema,
	size: z.number().int().positive().max(MACHINE_CHAT_FILES_MAX_BYTES),
});
export type RunnerChatFile = z.infer<typeof RunnerChatFileSchema>;

export const MachineToolRequesterSchema = z.object({
	type: z.enum(["user", "tedi"]),
	id: z.string().min(1).max(200),
});

/** One file a chat reply needs, read once with its ticket and kept in memory. */
export const MachineChatFileLinkSchema = z.object({
	name: z.string(),
	mimeType: ChatFileMimeTypeSchema,
	size: z.number().int().positive().max(MACHINE_CHAT_FILES_MAX_BYTES),
	url: z.string().max(500),
	ticket: z.string().max(2_000),
});
export type MachineChatFileLink = z.infer<typeof MachineChatFileLinkSchema>;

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
				/** The canonical organization of the authenticated browser claim. */
				browserOrganizationId: BrowserCallSchema.shape.organization.optional(),
				browserMessageAt: z.number().int().positive().optional(),
				browserAccess: BrowserAccessSchema.optional(),
				input: z.record(
					z.string(),
					z.union([z.string(), z.number(), z.boolean()]),
				),
				/** Who asked, so the machine's own record can name them. */
				requestedBy: MachineToolRequesterSchema.optional(),
				/** The server accepts a larger picture for this call. */
				largePicture: z.literal(true).optional(),
				/** The files of a chat reply: where the machine reads each one. */
				chatFiles: z.array(MachineChatFileLinkSchema).optional(),
			}),
		)
		.max(10),
	/** Reported terminals nobody may use any more; the machine closes them. */
	closeTerminals: z.array(MachineToolCallIdSchema).max(50).optional(),
	/**
	 * Which of the `recheck` calls must not start any more, because the task's
	 * run or the owner's switch ended. Present whenever `recheck` was sent.
	 */
	endedCalls: z.array(MachineToolCallIdSchema).max(10).optional(),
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

export const ReadMachineCallReceiptsInputSchema = z.strictObject({
	checkWorkItemId: z.uuid().describe("Your Check Work Item"),
	attemptId: z.uuid().describe("Your current Attempt on that Check"),
	callIds: z
		.array(MachineToolCallIdSchema)
		.min(1)
		.max(30)
		.describe(
			"Call IDs the reviewed Work cites as `machine-call:<id>` evidence",
		),
});

/** What a call did, with none of its input, output or error text. */
export const MachineCallReceiptSchema = z.strictObject({
	callId: MachineToolCallIdSchema,
	machine: z.string(),
	tool: StoredMachineToolNameSchema,
	status: MachineToolCallStatusSchema,
	/** The runner process that claimed the call; absent when none did. */
	runnerId: z.string().optional(),
	/** The machine refused the call instead of running it. */
	refused: z.boolean(),
	/** How a command ended, such as `Exit code 0`. */
	commandEnd: z.string().max(100).optional(),
	createdAt: z.iso.datetime(),
	claimedAt: z.iso.datetime().optional(),
	finishedAt: z.iso.datetime().optional(),
});
export type MachineCallReceipt = z.infer<typeof MachineCallReceiptSchema>;

export const ReadMachineCallReceiptsResultSchema = z.strictObject({
	reviewedWorkItemId: z.uuid(),
	receipts: z.array(MachineCallReceiptSchema).max(30),
	/** Asked for, but not cited by the reviewed Work or without a receipt. */
	unavailable: z.array(MachineToolCallIdSchema).max(30),
});

export const MACHINE_IMAGE_DATA_PREFIX = "data:image/jpeg;base64,";
export function machineImageData(
	result: string,
	maxChars = MACHINE_TOOL_RESULT_MAX_CHARS,
): string | undefined {
	if (result.length > maxChars || !result.startsWith(MACHINE_IMAGE_DATA_PREFIX))
		return;
	const data = result.slice(MACHINE_IMAGE_DATA_PREFIX.length);
	if (data.length % 4 === 0 && /^\/9j\/[A-Za-z0-9+/]+={0,2}$/.test(data))
		return data;
}

export function machineToolImageData(
	tool: string,
	result: string,
): string | undefined {
	return machineImageData(
		result,
		tool === "browser_tab"
			? MACHINE_BROWSER_PICTURE_MAX_CHARS
			: MACHINE_TOOL_RESULT_MAX_CHARS,
	);
}
