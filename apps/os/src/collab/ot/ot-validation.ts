// Adapted and modified from Cloudflare OS under Apache-2.0; see THIRD_PARTY_NOTICES.md.
import { applyCodeChange, changedPaths, type CodeContent } from "./code-change";
import { validateCodeChangeSchema } from "./code-change-validation";
import {
	CODE_CHANGE_CLIENT_ID_PATTERN,
	type CodeChangeRow,
	type CodeChangeSubmission,
} from "./wire";

export function foldRows(
	base: CodeContent,
	rows: readonly CodeChangeRow[],
): CodeContent {
	let content = base;
	for (const row of rows) content = applyCodeChange(content, row.change);
	return content;
}

/** The bytes a dedupe digest covers: everything that affects what the change does. */
export function digestInput(submission: CodeChangeSubmission): string {
	return JSON.stringify({
		generation: submission.generation,
		revision: submission.revision,
		change: submission.change,
	});
}

/**
 * Step (a): the submission's own invariants plus `validateCodeChangeSchema` on the change. Returns
 * the failure message, or `null` when the submission is well-formed.
 *
 * The envelope fields are re-checked even though `parseCodeChangeSubmission` established them,
 * because `submit` is also reachable from in-process producers whose values the compiler typed but
 * never range-checked. They are cheap.
 */
export function validateSubmissionShape(
	submission: CodeChangeSubmission,
): string | null {
	if (!CODE_CHANGE_CLIENT_ID_PATTERN.test(submission.clientId)) {
		return "Invalid clientId.";
	}
	if (!Number.isSafeInteger(submission.seq) || submission.seq < 1) {
		return "Invalid seq.";
	}
	if (
		!Number.isSafeInteger(submission.generation) ||
		submission.generation < 0 ||
		!Number.isSafeInteger(submission.revision) ||
		submission.revision < 0
	) {
		return "Invalid generation/revision.";
	}
	try {
		validateCodeChangeSchema(submission.change);
	} catch (error) {
		return (error as Error).message;
	}
	if (changedPaths(submission.change).length === 0) {
		return "A code change submission must change something.";
	}
	return null;
}
