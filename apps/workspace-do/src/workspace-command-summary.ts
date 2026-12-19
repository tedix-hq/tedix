import type { MachineToolCall } from "@tedix/api-contract/schemas/machine-tool-calls";
import { wrapUntrustedInput } from "@tedix/chat-transport/untrusted-input";
import type { WorkspaceStorage } from "./runtime";

export const COMMAND_SUMMARY_PREFIX = "command-summary:";

export type CommandOutcome = { status: string; output?: string };

export type CommandFileRead = {
	pathPattern: string;
	folder?: string;
	workspace?: string;
};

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

export function summaryOwnsApproval(
	store: WorkspaceStorage,
	approval: { turn_id: string; binding: string; args: string },
) {
	return (
		approval.binding === "machine" &&
		store.get(commandSummaryKey(approval.turn_id)) !== undefined &&
		approvalSummaryLabel(approval.args) !== undefined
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

export function commandSummaryPrompt(
	request: string,
	jobs: { label: string; outcome: CommandOutcome }[],
) {
	return [
		"Give one combined answer to the original request using the job results below. If the person asked for a recommendation, give one grounded recommendation if the available results support it. State which jobs succeeded, failed, or did not run, and what could not be verified. Never treat a missing result, pending approval, or a failed job as evidence of success. Do not retry, ask for approval, or take any action.",
		`Original request: ${wrapUntrustedInput(request, "original_request")}`,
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
