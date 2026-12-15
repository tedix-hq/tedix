import type { RunSteeringMessage } from "@tedix/api-contract/schemas/kernel-run-control";

export const REPOSITORY_FEEDBACK_WAIT_TOOL = "wait_for_repository_feedback";
export const REPOSITORY_FEEDBACK_WAIT_MS = 120_000;

// Matches the Work Item repository feedback route's dedicated receipt IDs.
const isRepositoryFeedback = (message: RunSteeringMessage) =>
	message.id.startsWith("work-feedback:");

export function repositoryFeedbackReadIds(
	messages: readonly RunSteeringMessage[],
) {
	return messages
		.filter(
			(message) => isRepositoryFeedback(message) && message.status === "read",
		)
		.map((message) => message.id);
}

export function repositoryFeedbackWaitOutcome(
	now: number,
	deadlineAt: number,
	priorReadIds: readonly string[],
	messages: readonly RunSteeringMessage[],
) {
	if (now >= deadlineAt) return "timeout";
	return messages.some(
		(message) =>
			isRepositoryFeedback(message) &&
			(message.status === "queued" ||
				(message.status === "read" && !priorReadIds.includes(message.id))),
	)
		? "feedback_received"
		: null;
}
