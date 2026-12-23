import type { MachineToolCall } from "@tedix/api-contract/schemas/machine-tool-calls";
import { wrapUntrustedInput } from "@tedix/chat-transport/untrusted-input";
import type { SqlEventLedger } from "./event-ledger";
import type { WorkspaceStorage } from "./runtime";
import type { TurnRow } from "./workspace-chat-rows";

export const COMMAND_SUMMARY_PREFIX = "command-summary:";

export type CommandOutcome = { status: string; output?: string };

export type CommandLocation = {
	folder?: string;
	workspace?: string;
};

export type CommandFileRead = CommandLocation & { pathPattern: string };
export type CommandFollowup =
	| CommandFileRead
	| (CommandLocation & { investigate: true; multiFile?: true });

export function investigationEvidence(
	call: MachineToolCall,
): { stop: string } | { paths: string[] } {
	if (call.status !== "done" || call.error)
		return { stop: "The background discovery failed or expired." };
	if ((call.result?.length ?? 0) > 6_000)
		return {
			stop: "The discovery returned too much file evidence to choose safely.",
		};
	const lines = (call.result ?? "").split(/\r?\n/);
	if (lines.at(-1) === "") lines.pop();
	if (lines.shift() !== "Exit code 0")
		return { stop: "The background discovery did not exit successfully." };
	// The runner may prefix stdout with its checkout isolation receipt.
	if (lines[0]?.startsWith("Isolated checkout: /")) lines.shift();
	if (lines.length === 0 || (lines.length === 1 && lines[0] === "(no output)"))
		return { stop: "The discovery returned no candidate files." };
	return candidatePaths(lines, "The discovery");
}

/** Candidate paths from a read-only find_files result, or why it stopped. */
export function fileSearchEvidence(
	call: MachineToolCall,
): { stop: string } | { paths: string[] } {
	if (call.status !== "done" || call.error)
		return { stop: "The file search failed or expired." };
	const lines = (call.result ?? "").split(/\r?\n/).filter(Boolean);
	if (lines.at(-1)?.startsWith("[showing the first ")) lines.pop();
	if (lines.length === 0 || (lines.length === 1 && lines[0] === "No matches"))
		return { stop: "The file search found no matching files." };
	return candidatePaths(lines, "The file search");
}

function candidatePaths(
	lines: string[],
	source: string,
): { stop: string } | { paths: string[] } {
	if (lines.length > 12 || lines.some((path) => !isInvestigationPath(path)))
		return {
			stop: `${source} returned unsafe or unexpected file evidence.`,
		};
	return { paths: [...new Set(lines)] };
}

export function isInvestigationPath(path: string): boolean {
	return (
		path.length <= 1_000 &&
		path.split("/").every((part) => /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(part))
	);
}

export function commandResultPath(
	call: MachineToolCall,
	{ pathPattern }: CommandFileRead,
): string | undefined {
	if (call.status !== "done" || call.error) return;
	const match = /^Exit code 0\n([A-Za-z0-9_.\-/]{1,1000})\r?\n?$/.exec(
		call.result ?? "",
	);
	if (!match) return;
	const path = match[1]!;
	const segments = path.split("/");
	const pattern = pathPattern.split("/");
	if (
		segments.length === pattern.length &&
		segments.every(
			(segment, index) =>
				segment.length > 0 &&
				segment !== "." &&
				segment !== ".." &&
				(segment === pattern[index] ||
					(pattern[index] === "*" && !segment.startsWith("."))),
		)
	)
		return path;
}

export type CommandSummary = {
	conversationId: string;
	sourceTurnId: string;
	jobs: number;
	due: number;
	expires: number;
	calls: Record<string, string>;
};

export function commandSummaryKey(turnId: string) {
	return `${COMMAND_SUMMARY_PREFIX}${turnId}`;
}

export function commandSummaryLabel(value: unknown): string | undefined {
	return typeof value === "string"
		? value.trim().slice(0, 120).toWellFormed() || undefined
		: undefined;
}

export function approvalSummaryLabel(args: string): string | undefined {
	const [call] = JSON.parse(args) as {
		tool?: unknown;
		input?: { background?: unknown };
		summaryLabel?: unknown;
	}[];
	if (call?.tool === "run_command" && call.input?.background === true)
		return commandSummaryLabel(call.summaryLabel);
}

export function commandFollowupOwnsApproval(
	store: WorkspaceStorage,
	approval: { turn_id: string; binding: string; args: string },
) {
	if (approval.binding !== "machine") return false;
	const [call] = JSON.parse(approval.args) as {
		tool?: unknown;
		input?: { background?: unknown };
		investigate?: unknown;
	}[];
	return (
		call?.tool === "run_command" &&
		call.input?.background === true &&
		(call.investigate === true ||
			(store.get(commandSummaryKey(approval.turn_id)) !== undefined &&
				approvalSummaryLabel(approval.args) !== undefined))
	);
}

export function commandOutcome(call: MachineToolCall): CommandOutcome {
	const output = (call.error ?? call.result ?? "")
		.trim()
		.slice(0, 6_000)
		.toWellFormed();
	const exit = /^Exit code (-?\d{1,3})$/.exec(
		(call.result ?? "").split("\n", 1)[0] ?? "",
	);
	const status =
		call.status === "expired"
			? "Expired before the machine picked it up"
			: call.status === "failed"
				? "Failed"
				: exit
					? exit[1] === "0"
						? "Succeeded (exit code 0)"
						: `Failed (exit code ${exit[1]})`
					: "Ended without a confirmed successful exit";
	return { status, ...(output ? { output } : {}) };
}

/** The person's own messages in this chat nearest before or after a turn, oldest first. */
export function personMessages(
	host: { store: WorkspaceStorage; events: SqlEventLedger },
	source: TurnRow,
	side: "earlier" | "later",
): string[] {
	if (source.first_seq === null) return [];
	const turns = host.store.exec<{ turn_id: string }>(
		`SELECT turn_id FROM turns WHERE conversation_id = ? AND actor_id = ? AND actor_kind = 'user' AND first_seq ${
			side === "earlier"
				? "< ? ORDER BY first_seq DESC"
				: "> ? ORDER BY first_seq"
		} LIMIT 10`,
		source.conversation_id,
		source.actor_id,
		source.first_seq,
	);
	if (side === "earlier") turns.reverse();
	return turns.flatMap(({ turn_id }) => {
		const [started] = host.events.ofTurn(turn_id, "turn.started");
		return started?.type === "turn.started" &&
			!started.commandReport &&
			!started.checkoutContinuation &&
			!started.runReport &&
			!started.fromAppId
			? [started.text]
			: [];
	});
}

/**
 * The request a background reply answers. That turn has no chat history, and
 * the turn that queued it may only say "start it now", so the person's earlier
 * messages come along to say what was asked.
 */
export function quotedRequest(
	host: { store: WorkspaceStorage; events: SqlEventLedger },
	source: TurnRow,
	text: string,
): string {
	const earlier = personMessages(host, source, "earlier");
	return [
		...(earlier.length
			? [
					`Earlier messages from the person in this chat, oldest first. When the original request refers back to a question asked here, answer that question:\n${earlier
						.map((message) =>
							wrapUntrustedInput(
								message.slice(0, 2_000).toWellFormed(),
								"earlier_message",
							),
						)
						.join("\n")}`,
				]
			: []),
		`Original request: ${wrapUntrustedInput(text, "original_request")}`,
	].join("\n\n");
}

export function commandSummaryPrompt(
	quoted: string,
	jobs: { label: string; outcome: CommandOutcome }[],
) {
	return [
		"Give one combined answer to the original request using the job results below. If the person asked for a recommendation, give one grounded recommendation if the available results support it. State which jobs succeeded, failed, or did not run, and what could not be verified. Never treat a missing result, pending approval, or a failed job as evidence of success. Do not retry, ask for approval, or take any action.",
		quoted,
		...jobs.map(({ label, outcome }, index) =>
			[
				`Job ${index + 1}: ${wrapUntrustedInput(label, "job_label")}`,
				`Status: ${outcome.status}`,
				...(outcome.output
					? [`Output: ${wrapUntrustedInput(outcome.output, "machine_tool")}`]
					: []),
			].join("\n"),
		),
	].join("\n\n");
}
