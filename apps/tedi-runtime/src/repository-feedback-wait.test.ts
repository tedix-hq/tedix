import assert from "node:assert/strict";
import {
	repositoryFeedbackReadIds,
	repositoryFeedbackWaitOutcome,
} from "./repository-feedback-wait";

{
	const old = {
		id: "work-feedback:old",
		content: "old",
		status: "read" as const,
	};
	const prior = repositoryFeedbackReadIds([old]);
	assert.equal(
		repositoryFeedbackWaitOutcome(1, 2, prior, [
			old,
			{ id: "home:steer:unrelated", content: "other", status: "queued" },
			{ id: "work-feedback:failed", content: "failed", status: "failed" },
		]),
		null,
	);
	const fresh = {
		id: "work-feedback:fresh",
		content: "new",
		status: "queued" as const,
	};
	assert.equal(
		repositoryFeedbackWaitOutcome(1, 2, prior, [old, fresh]),
		"feedback_received",
	);
	assert.equal(
		repositoryFeedbackWaitOutcome(1, 2, prior, [{ ...fresh, status: "read" }]),
		"feedback_received",
	);
	assert.equal(repositoryFeedbackWaitOutcome(2, 2, prior, [fresh]), "timeout");
}
