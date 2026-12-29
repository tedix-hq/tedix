import type { WorkAttemptStepKind } from "@tedix/api-contract/schemas/work-attempt-steps";
import { readableLead } from "@tedix/api-contract/utils/activity-feed-text";
import type { RunningWorkRow } from "@/lib/running-work";

const STEP_SENTENCE: Record<WorkAttemptStepKind, string> = {
	started: "Started working",
	message: "Wrote an update",
	command: "Ran a command",
	tool: "Used a tool",
	file_change: "Changed a file",
	error: "Ran into an error",
	follow_up: "Received a message",
	question: "Asked a question",
	stopped: "Was asked to stop",
	finished: "Finished its last step",
};

/** A run's newest step as one short sentence, without commands or codes. */
export function lastStepSentence(step: RunningWorkRow["lastStep"]) {
	if (!step) return "No step reported yet";
	return (
		(step.kind === "message" && step.text && readableLead(step.text)) ||
		STEP_SENTENCE[step.kind]
	);
}
