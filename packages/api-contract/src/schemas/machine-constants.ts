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
/** Typed text cannot be taken back, so a lost answer never counts as "not typed". */
export const MACHINE_TERMINAL_WRITE_UNKNOWN_ERROR =
	"Unknown whether this was typed: the machine did not answer in time. Read the terminal before you send it again";
export const MACHINE_TERMINAL_READ_MAX_WAIT_SECONDS = 20;
/** Open terminals one tedi or person may hold on one machine. */
export const MACHINE_TERMINALS_PER_REQUESTER = 3;
/** Open terminals on one machine, whoever opened them. */
export const MACHINE_TERMINALS_PER_MACHINE = 8;
/** A terminal nobody used for this long is closed. */
export const MACHINE_TERMINAL_IDLE_MS = 2 * 60 * 60_000;
/** A terminal ends after this long even while it is used. */
export const MACHINE_TERMINAL_MAX_AGE_MS = 24 * 60 * 60_000;

export const MACHINE_TOOL_INPUT_MAX_CHARS = 4_000;
export const MACHINE_FILE_CONTENT_MAX_CHARS = 200_000;
/** The stored input of a file write or edit: its content plus the other fields. */
export const MACHINE_WRITE_INPUT_MAX_CHARS = 220_000;
export const MACHINE_TOOL_RESULT_MAX_CHARS = 20_000;
/** A browser screenshot's JPEG data URL, including its prefix. */
export const MACHINE_BROWSER_PICTURE_MAX_CHARS = 192_000;
export const MACHINE_TOOL_ERROR_MAX_CHARS = 1_000;

/** Work evidence cites a machine call as `machine-call:<call id>`. */
export const MACHINE_CALL_REF_PREFIX = "machine-call:";

/** A chat turn waits this long for the person's machine to come online. */
export const MACHINE_CHAT_TURN_CLAIM_WINDOW_MS = 30 * 60_000;
/** A claimed chat turn may take this long to answer. */
export const MACHINE_CHAT_TURN_ANSWER_WINDOW_MS = 10 * 60_000;
/** The transcript and instructions a chat turn sends to the machine. */
/** Room for the text of attached files in one message answered on the person's own computer. */
export const MACHINE_CHAT_FILE_TEXT_MAX_CHARS = 130_000;
export const MACHINE_CHAT_TURN_PROMPT_MAX_CHARS = 200_000;

export const HOME_MACHINE_WRITE_ACTION = "machine.home_write";

export const MACHINE_READ_FILE_MAX_LINES = 400;

/** Files one chat reply may take to the person's own computer, and their size together. */
export const MACHINE_CHAT_FILES_MAX = 5;
export const MACHINE_CHAT_FILES_MAX_BYTES = 8 * 1024 * 1024;

/** A list of machine tool calls reaches this far back when no start is given. */
export const MACHINE_TOOL_CALL_LIST_DEFAULT_RANGE_MS = 24 * 60 * 60_000;
/** The longest time range one list of machine tool calls may cover. */
export const MACHINE_TOOL_CALL_LIST_MAX_RANGE_MS = 7 * 24 * 60 * 60_000;
