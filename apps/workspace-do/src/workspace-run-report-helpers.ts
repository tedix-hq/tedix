import {
	MACHINE_COMMAND_ANSWER_WINDOW_MS,
	MACHINE_TOOL_CALL_CLAIM_WINDOW_MS,
} from "@tedix/api-contract/schemas/machine-constants";
import type { WorkspaceMachineResult } from "@tedix/api-contract/schemas/workspace-machine";
import {
	commandOutcome,
	type CommandFollowup,
	type CommandOutcome,
	type CommandSummary,
} from "./workspace-command-summary";

// D1 can refuse requests for the remainder of its ten-second resource window.
export const RUN_REPORT_RETRY_MS = 11_000;
export const RUN_REPORT_RETRIES_KEY = "run-report-retries";
export const COMMAND_SUBSCRIPTION_PREFIX = "command-subscription:";
export const COMMAND_POLL_MS = 10_000;
export const COMMAND_RETRY_MS = 30_000;
const COMMAND_SUBSCRIPTION_MS =
	MACHINE_TOOL_CALL_CLAIM_WINDOW_MS +
	MACHINE_COMMAND_ANSWER_WINDOW_MS +
	10 * 60_000;

export type CommandSubscription = {
	conversationId: string;
	sourceTurnId: string;
	callId: string;
	due: number;
	expires: number;
	checkout?: true;
	review?: true;
	/** Stored under the original fixed-read key for existing subscriptions. */
	readAfter?: CommandFollowup;
};

type CommandSource = { turnId: string; conversationId: string };
type CommandCompletion = NonNullable<
	Extract<WorkspaceMachineResult, { status: "commandEvent" }>["terminal"]
>;

export function commandSubscriptionKey(callId: string) {
	return `${COMMAND_SUBSCRIPTION_PREFIX}${callId}`;
}

export function runReportRetriedKey(turnId: string) {
	return `run-report-retried:${turnId}`;
}

export function validateCommandJobCount(jobs: unknown): number {
	if (
		typeof jobs !== "number" ||
		!Number.isInteger(jobs) ||
		jobs < 2 ||
		jobs > 8
	)
		throw new Error("Name the number of background jobs to combine (2 to 8).");
	return jobs;
}

export function createCommandSummary(
	turn: CommandSource,
	jobs: number,
	now: number,
): CommandSummary {
	return {
		conversationId: turn.conversationId,
		sourceTurnId: turn.turnId,
		jobs,
		due: now + COMMAND_POLL_MS,
		expires: now + COMMAND_SUBSCRIPTION_MS,
		calls: {},
	};
}

export function addCommandToSummary(
	summary: CommandSummary,
	callId: string,
	label: string,
	due: number,
): CommandSummary {
	return {
		...summary,
		due: Math.min(summary.due, due),
		calls: { ...summary.calls, [callId]: label },
	};
}

export function createCommandSubscription(
	turn: CommandSource,
	callId: string,
	due: number,
	now: number,
	readAfter?: CommandFollowup,
): CommandSubscription {
	return {
		conversationId: turn.conversationId,
		sourceTurnId: turn.turnId,
		callId,
		due,
		expires: now + COMMAND_SUBSCRIPTION_MS,
		...(readAfter ? { readAfter } : {}),
	};
}

export function matchesCommandCompletion(
	{ event, call }: CommandCompletion,
	organizationId: string,
	callId: string,
): boolean {
	return (
		event.data.organization_id === organizationId &&
		event.data.call_id === callId &&
		call.callId === callId &&
		call.tool === "run_command" &&
		call.status === event.data.status
	);
}

export function summarizeCommandJobs(
	organizationId: string,
	expectedJobs: number,
	calls: [callId: string, label: string][],
	results: WorkspaceMachineResult[],
	approvals: { label: string; status: string }[],
) {
	const jobs: { label: string; outcome: CommandOutcome }[] = calls.map(
		([callId, label], index) => {
			const result = results[index];
			const terminal =
				result?.status === "commandEvent" ? result.terminal : null;
			if (!terminal)
				return {
					label,
					outcome: { status: "No final result was available" },
				};
			if (!matchesCommandCompletion(terminal, organizationId, callId))
				throw new Error("Machine completion did not match the summary");
			return { label, outcome: commandOutcome(terminal.call) };
		},
	);
	for (const { label, status } of approvals) {
		jobs.push({
			label,
			outcome: {
				status:
					status === "denied"
						? "Did not run: approval was denied"
						: status === "failed"
							? "Did not produce a result: the approved request failed"
							: status === "unknown" || status === "sending"
								? "The command may have run. Check the computer before trying again."
								: "Did not run: still awaiting approval",
			},
		});
	}
	while (jobs.length < expectedJobs)
		jobs.push({
			label: "Unsubmitted job",
			outcome: { status: "No machine call was queued" },
		});
	return jobs;
}
