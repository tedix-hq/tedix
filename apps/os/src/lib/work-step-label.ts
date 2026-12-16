import type { WorkAttemptStepKind } from "@tedix/api-contract/schemas/work-attempt-steps";

/** How each kind of run step reads to a person. */
export const STEP_LABEL: Record<WorkAttemptStepKind, string> = {
	started: "Started",
	message: "Message",
	command: "Command",
	tool: "Tool",
	file_change: "File change",
	error: "Error",
	follow_up: "Follow-up",
	question: "Question",
	stopped: "Stopped",
	finished: "Finished",
};
