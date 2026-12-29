import * as z from "zod";
import {
	MACHINE_CHAT_TURN_CLAIM_WINDOW_MS,
	MACHINE_TOOL_CALL_CLAIM_WINDOW_MS,
} from "./machine-constants";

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
	"read_desktop_nightly_diff",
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
	"control_mac",
	"browser_tab",
	"terminal_open",
	"terminal_write",
	"terminal_read",
	"terminal_close",
] as const;
/**
 * An independent opinion from a model on the machine that has no tools. The
 * material is data, so it may describe deleting or publishing: nothing can act
 * on it. A machine lists it only when its owner switched the write tools on,
 * because it spends the owner's plan.
 */
export const MACHINE_REVIEW_TOOL = "run_review" as const;
export const MACHINE_TOOL_NAMES = [
	MACHINE_REVIEW_TOOL,
	...MACHINE_READ_TOOL_NAMES,
	...MACHINE_HOME_TOOL_NAMES,
	...MACHINE_WRITE_TOOL_NAMES,
] as const;
export const MachineToolNameSchema = z.enum(MACHINE_TOOL_NAMES);
export type MachineToolName = z.infer<typeof MachineToolNameSchema>;

/**
 * A chat turn answered by the signed-in coding agent on the sender's own
 * machine, because they chose it or the organization has Tedix credits off. Only Tedix queues
 * it, for the person who sent the turn; agents and tedis cannot call it, so
 * it is not one of {@link MACHINE_TOOL_NAMES}.
 */
export const MACHINE_CHAT_TURN_TOOL = "run_chat_turn" as const;
/** The same, answered by Codex on the sender's ChatGPT plan. */
export const MACHINE_CODEX_CHAT_TURN_TOOL = "run_codex_chat_turn" as const;
/** Reported next to the tools by a runner that can fetch a chat reply's files. */
export const MACHINE_CHAT_FILES_FEATURE = "chat_files" as const;
export const MACHINE_LOCAL_CHAT_TURN_TOOL = "run_local_chat_turn" as const;
export function isMachineChatTurn(tool: string): boolean {
	return (
		tool === MACHINE_CHAT_TURN_TOOL ||
		tool === MACHINE_CODEX_CHAT_TURN_TOOL ||
		tool === MACHINE_LOCAL_CHAT_TURN_TOOL
	);
}
/** Every tool a queued call may name: the agent tools and the chat turn. */
export const MACHINE_STORED_TOOL_NAMES = [
	...MACHINE_TOOL_NAMES,
	MACHINE_CHAT_TURN_TOOL,
	MACHINE_CODEX_CHAT_TURN_TOOL,
	MACHINE_LOCAL_CHAT_TURN_TOOL,
] as const;
export const StoredMachineToolNameSchema = z.enum(MACHINE_STORED_TOOL_NAMES);
export type StoredMachineToolName = z.infer<typeof StoredMachineToolNameSchema>;

/** How long a queued call waits for a runner to claim it. */
export function machineCallClaimWindowMs(tool: StoredMachineToolName) {
	return isMachineChatTurn(tool)
		? MACHINE_CHAT_TURN_CLAIM_WINDOW_MS
		: MACHINE_TOOL_CALL_CLAIM_WINDOW_MS;
}

export const HOME_MACHINE_WRITE_TOOLS = [
	"clean_storage",
	"write_file",
	"edit_file",
	"apply_patch",
	"run_command",
	"push_branch",
	"control_mac",
	"browser_tab",
	"terminal_open",
	"terminal_write",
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
/**
 * Why a computer does not take a tool now. A computer that lists no write
 * tools at all may only be reconnecting: older runners leave them out for a
 * short while after a restart.
 */
export function machineToolNotAccepted(
	machineName: string,
	tool: string,
	accepted: readonly string[],
): string {
	return isMachineWriteTool(tool) && !accepted.some(isMachineWriteTool)
		? `${machineName} does not take ${tool} right now, so nothing was run. It may be reconnecting after its runner restarted: try again in a minute. If it is refused again, changing files and running commands are switched off for this computer`
		: `${machineName} does not accept ${tool}`;
}
export function isMachineCommandControl(
	tool: unknown,
): tool is "read_command_output" | "stop_command" {
	return tool === "read_command_output" || tool === "stop_command";
}
/** Tools of a terminal that stays open between calls. */
export function isMachineTerminalTool(
	tool: unknown,
): tool is
	| "terminal_open"
	| "terminal_write"
	| "terminal_read"
	| "terminal_close" {
	return tool === "terminal_open" || isMachineTerminalUse(tool);
}
/** Calls that name a terminal an earlier `terminal_open` call opened. */
export function isMachineTerminalUse(
	tool: unknown,
): tool is "terminal_write" | "terminal_read" | "terminal_close" {
	return tool === "terminal_write" || isMachineTerminalControl(tool);
}
/** Reading or closing one's own terminal types nothing, so it asks nobody. */
export function isMachineTerminalControl(
	tool: unknown,
): tool is "terminal_read" | "terminal_close" {
	return tool === "terminal_read" || tool === "terminal_close";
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
	if (isMachineWriteTool(tool) || tool === MACHINE_REVIEW_TOOL) return true;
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
