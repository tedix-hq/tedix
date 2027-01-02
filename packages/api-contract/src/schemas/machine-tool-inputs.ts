import * as z from "zod";
import {
	MACHINE_CHAT_TURN_PROMPT_MAX_CHARS,
	MACHINE_COMMAND_MAX_TIMEOUT_SECONDS,
	MACHINE_FILE_CONTENT_MAX_CHARS,
	MACHINE_READ_FILE_MAX_LINES,
	MACHINE_TERMINAL_READ_MAX_WAIT_SECONDS,
	MACHINE_TOOL_INPUT_MAX_CHARS,
	MACHINE_WRITE_INPUT_MAX_CHARS,
} from "./machine-constants";
import { machineTerminalTextProblem } from "./machine-terminal-text";
import {
	isMachineHomePath,
	MACHINE_CHAT_TURN_TOOL,
	MACHINE_CODEX_CHAT_TURN_TOOL,
	MACHINE_REVIEW_TOOL,
	type StoredMachineToolName,
} from "./machine-tool-names";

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

/** The call id `terminal_open` returned; it names the terminal from then on. */
const TerminalIdSchema = z.uuid({
	error: "Give the terminal id terminal_open returned",
});

const MachineChatTurnSchema = z.strictObject({
	system: z.string().max(MACHINE_CHAT_TURN_PROMPT_MAX_CHARS),
	prompt: z.string().min(1).max(MACHINE_CHAT_TURN_PROMPT_MAX_CHARS),
});
export const LocalChatServerSchema = z.enum(["lmstudio", "ollama"]);

const BROWSER_WAIT_MAX_SECONDS = 20;
const tab = z.uuid();
const target = z.uuid();
const shownText = z.string().trim().min(1).max(200);
const readFrom = z.number().int().min(0).max(100_000_000).optional();
const scrollBy = z.number().int().min(-10_000).max(10_000).optional();
const BROWSER_KEY =
	/^(?:(?:Alt|Control|Meta|Shift)\+){0,4}(?:Enter|Tab|Escape|Space|Backspace|Delete|Home|End|PageUp|PageDown|Arrow(?:Up|Down|Left|Right)|F(?:[1-9]|1[0-2])|[^\s\p{C}])$/u;
/**
 * One key, with modifiers in front of it. Checked here and not as a schema
 * pattern, because some model providers refuse a tool with such a pattern.
 */
const browserKey = z
	.string()
	.min(1)
	.max(40)
	.refine((key) => BROWSER_KEY.test(key), {
		message:
			"Use one key such as Enter, Escape, ArrowDown, Shift+Tab or Meta+a",
	})
	// The clipboard is the person's, and can hold a password they copied.
	.refine((key) => !/(?:Control|Meta)\+(?:.*\+)?[cvx]$/i.test(key), {
		message: "Copy, cut and paste are not available",
	});
const browserUrl = z
	.url({ protocol: /^https$/ })
	.max(2048)
	.refine((value) => {
		const url = URL.parse(value);
		return url && !url.username && !url.password;
	});
export const BrowserActionSchema = z.discriminatedUnion("action", [
	z.strictObject({ action: z.literal("open"), url: browserUrl }),
	z.strictObject({ action: z.literal("navigate"), tab, url: browserUrl }),
	z.strictObject({ action: z.literal("list") }),
	z.strictObject({
		action: z.literal("console"),
		tab,
		text: z.string().max(120).optional(),
	}),
	z.strictObject({
		action: z.literal("network"),
		tab,
		failedOnly: z.boolean().optional(),
	}),
	z.strictObject({
		action: z.literal("snapshot"),
		tab,
		/** Reads on where an incomplete snapshot says its text or controls end. */
		textFrom: readFrom,
		controlsFrom: readFrom,
	}),
	z.strictObject({ action: z.enum(["handoff", "close"]), tab }),
	z.strictObject({ action: z.literal("click"), tab, target }),
	z.strictObject({
		action: z.literal("type"),
		tab,
		target,
		text: z.string().min(1).max(1024),
	}),
	z
		.strictObject({
			action: z.literal("scroll"),
			tab,
			/** Scrolls the area this control is in; the page when omitted. */
			target: target.optional(),
			/** Pixels to the right; negative goes left. */
			x: scrollBy,
			/** Pixels down; negative goes up. */
			y: scrollBy,
		})
		.refine((input) => input.x || input.y, "Give x or y"),
	z
		.strictObject({
			action: z.literal("hover"),
			tab,
			target: target.optional(),
			/** The exact text shown there, for something that is not a control. */
			text: shownText.optional(),
		})
		.refine(
			(input) => (input.target === undefined) !== (input.text === undefined),
			"Give either target or text",
		),
	z.strictObject({
		action: z.literal("press"),
		tab,
		/** Focused first; without it the key goes to what has the focus. */
		target: target.optional(),
		key: browserKey,
	}),
	z.strictObject({
		action: z.literal("select"),
		tab,
		target,
		option: z.string().min(1).max(200),
	}),
	z
		.strictObject({
			action: z.literal("drag"),
			tab,
			target,
			to: target.optional(),
			/** The exact text shown where to drop it. */
			toText: shownText.optional(),
		})
		.refine(
			(input) => (input.to === undefined) !== (input.toText === undefined),
			"Give either to or toText",
		),
	/**
	 * A click, or a key or drop, that the tedi knows sends, buys, deletes or
	 * gives access. The person is always asked first. It can only add a question:
	 * Tedix Desktop also asks by itself about the plain actions.
	 */
	z
		.strictObject({
			action: z.literal("confirm"),
			tab,
			target,
			key: browserKey.optional(),
			to: target.optional(),
			toText: shownText.optional(),
		})
		.refine(
			(input) =>
				[input.key, input.to, input.toText].filter(
					(value) => value !== undefined,
				).length < 2,
			"Give only one of key, to and toText",
		),
	// No CSS selector: one could test a password or a hidden token bit by bit.
	z
		.strictObject({
			action: z.literal("wait_for"),
			tab,
			text: shownText.optional(),
			/** The label of a control, as a snapshot gives it. */
			control: shownText.optional(),
			seconds: z.number().int().min(1).max(BROWSER_WAIT_MAX_SECONDS).optional(),
		})
		.refine(
			(input) => (input.text === undefined) !== (input.control === undefined),
			"Give either text or control",
		),
	// These two had other names before. An app that does not know the new ones
	// refuses them, so never bring "screenshot" or "start_recording" back.
	z.strictObject({ action: z.literal("take_picture"), tab }),
	/** A video of the tab, saved in the person's Downloads folder. */
	z.strictObject({ action: z.literal("record_video"), tab }),
	z.strictObject({ action: z.literal("stop_recording"), tab }),
	/** The person picks the file on their Mac; no path is given or returned. */
	z.strictObject({ action: z.literal("upload"), tab, target }),
	/** Saves the file of a link or button in the Files of the chat's workspace. */
	z.strictObject({ action: z.literal("download"), tab, target }),
]);
export type BrowserAction = z.infer<typeof BrowserActionSchema>;
/** Tedix Desktop's answer to a request it does not know. */
export const BROWSER_REQUEST_UNKNOWN =
	"This version of Tedix Desktop does not know this request.";
/**
 * What to do when the computer refused a browser request that Tedix had
 * already checked: its app or command-line tool does not know the request yet.
 */
export function browserUpdateHint(call: {
	tool: string;
	status: string;
	error?: string | undefined;
}) {
	if (call.tool !== "browser_tab" || call.status !== "failed" || !call.error)
		return undefined;
	if (
		call.error.includes(BROWSER_REQUEST_UNKNOWN) ||
		// The command-line tool checks a request with this file's own list.
		call.error.includes("action: Invalid discriminator value")
	)
		return "Tedix on this computer is too old for this. Tell the person to update Tedix Desktop, then try again.";
	// Apps before the message above gave this one answer for both cases.
	if (call.error.includes("Browser tab unavailable or request invalid"))
		return "Call list. If the tab is still there, Tedix Desktop is too old for this: tell the person to update it, then try again. If not, open the page again or ask the person to share it.";
	return undefined;
}
const identity = z.string().regex(/^[a-zA-Z0-9._:@-]{1,160}$/);
const browserChat = z.string().regex(/^[a-f0-9]{64}$/);
/** The open chat and its tedi, as the person's own page tells Tedix Desktop. */
export const BrowserChatSchema = z.strictObject({
	organization: identity,
	workspaceId: z.uuid().optional(),
	sharedOnly: z.literal(true).optional(),
	chat: browserChat,
	tedi: z.strictObject({
		id: identity,
		name: z.string().trim().min(1).max(200),
	}),
});
export type BrowserChat = z.infer<typeof BrowserChatSchema>;
export const ReadBrowserChatResultSchema = BrowserChatSchema.nullable();
export const ReadBrowserChatInputSchema = z.strictObject({
	/** Omitted for a Home conversation, which the API resolves separately. */
	workspaceId: z.uuid().optional(),
	conversationId: z.string().min(1).max(500),
	/** Null when the chat names no tedi, so the workspace's default answers. */
	tediId: z.string().min(1).max(200).nullable(),
});
export const BrowserCallSchema = z.strictObject({
	organization: identity,
	chat: browserChat,
	requestedBy: z.strictObject({ type: z.literal("tedi"), id: identity }),
	request: BrowserActionSchema,
	browserMessageAt: z.number().int().positive().optional(),
	largePicture: z.literal(true).optional(),
});
export const browserSocketNames = {
	stable: ".tedix-browser.sock",
	nightly: ".tedix-browser-nightly.sock",
	local: ".tedix-browser-local.sock",
} as const;
// Route without disclosing the action, page URL or typed text to other builds.
export const BrowserRouteSchema = z.strictObject({
	route: browserChat,
	tab: z.string().max(128).optional(),
});
export const MACHINE_TOOL_INPUT_SCHEMAS = {
	control_mac: z.strictObject({ task: z.string().trim().min(1).max(2000) }),
	browser_tab: BrowserActionSchema,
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
	read_desktop_nightly_diff: z.strictObject({}),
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
	terminal_open: z
		.strictObject({
			...fileLocation,
			/** The program the terminal runs; a shell when omitted. */
			command: z
				.string()
				.min(1)
				.max(3_500)
				.regex(/^[^\0]+$/, "A command cannot hold a null character")
				.optional(),
		})
		.refine(
			(input) => !(input.workspace && input.folder),
			writeLocationMessage,
		),
	terminal_write: z
		.strictObject({
			terminal: TerminalIdSchema,
			/** Whole lines; Enter is pressed after each one. */
			text: z
				.string()
				.max(3_500)
				.superRefine((text, context) => {
					const problem = machineTerminalTextProblem(text);
					if (problem) context.addIssue({ code: "custom", message: problem });
				})
				.optional(),
			key: z.enum(["ctrl_c", "ctrl_d"]).optional(),
		})
		.refine(
			(input) => (input.text === undefined) !== (input.key === undefined),
			"Give either text or key",
		),
	terminal_read: z.strictObject({
		terminal: TerminalIdSchema,
		/** Where to continue: the next offset an earlier call returned. */
		offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
		/** Wait this long for output after the offset before answering. */
		waitSeconds: z
			.number()
			.int()
			.min(0)
			.max(MACHINE_TERMINAL_READ_MAX_WAIT_SECONDS)
			.optional(),
	}),
	terminal_close: z.strictObject({ terminal: TerminalIdSchema }),
	run_review: z.strictObject({
		question: z.string().trim().min(1).max(4_000),
		/** Passed to the reviewer as data; it is never run. */
		material: z.string().min(1).max(MACHINE_CHAT_TURN_PROMPT_MAX_CHARS),
	}),
	run_chat_turn: MachineChatTurnSchema,
	run_codex_chat_turn: MachineChatTurnSchema,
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
			: tool === MACHINE_CHAT_TURN_TOOL ||
				  tool === MACHINE_CODEX_CHAT_TURN_TOOL ||
				  tool === MACHINE_REVIEW_TOOL
				? MACHINE_WRITE_INPUT_MAX_CHARS
				: MACHINE_TOOL_INPUT_MAX_CHARS;
	if (JSON.stringify(parsed.data).length > maxChars)
		return { ok: false, message: "The input is too long" };
	return { ok: true, input: parsed.data as MachineToolInput };
}
