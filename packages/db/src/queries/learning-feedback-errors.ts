export class LearningFeedbackIdempotencyConflictError extends Error {
	constructor(
		kind: "interaction" | "attribution" | "measurement" | "proposal",
	) {
		super(`Idempotency key was already used for a different ${kind}`);
		this.name = "LearningFeedbackIdempotencyConflictError";
	}
}
