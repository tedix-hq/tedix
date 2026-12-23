import assert from "node:assert/strict";
import {
	armWorkflowTerminalReconciliation,
	decideWorkflowTerminalReconciliation,
	turnFailureNoticeText,
	WORKFLOW_TERMINAL_RECONCILE_MAX_POLLS,
	WORKFLOW_RETRY_OWNERSHIP_MS,
	workflowTerminalReconcileDelaySeconds,
} from "./workflow-terminal-reconciliation";

// A stale reset error must never restart a completed or still-active run.
const retryableReset = { errorIsTransientReset: true, redrivesRemaining: true };
assert.equal(
	decideWorkflowTerminalReconciliation("complete", retryableReset).action,
	"complete",
);
for (const status of [
	undefined,
	"unknown",
	"queued",
	"running",
	"paused",
	"waiting",
	"waitingForPause",
]) {
	assert.equal(
		decideWorkflowTerminalReconciliation(status, retryableReset).action,
		"defer",
		status,
	);
}

// Healthy turns run past 10 minutes; the poll window must outlast them while
// staying inside the retry ownership that keeps the orphan sweep away.
{
	let windowSeconds = 0;
	for (
		let attempt = 1;
		attempt <= WORKFLOW_TERMINAL_RECONCILE_MAX_POLLS;
		attempt++
	)
		windowSeconds += workflowTerminalReconcileDelaySeconds(attempt);
	assert.ok(windowSeconds >= 20 * 60, `poll window ${windowSeconds}s`);
	assert.ok(windowSeconds * 1000 < WORKFLOW_RETRY_OWNERSHIP_MS);
}

for (const status of ["errored", "terminated"]) {
	assert.equal(
		decideWorkflowTerminalReconciliation(status, retryableReset).action,
		"redrive",
		status,
	);
	assert.equal(
		decideWorkflowTerminalReconciliation(status, {
			errorIsTransientReset: true,
			redrivesRemaining: false,
		}).action,
		"fail",
		`${status}: retries exhausted`,
	);
	assert.equal(
		decideWorkflowTerminalReconciliation(status, {
			errorIsTransientReset: false,
			redrivesRemaining: true,
		}).action,
		"fail",
		`${status}: permanent failure`,
	);
}

{
	type Schedule = Parameters<typeof armWorkflowTerminalReconciliation>[1];
	const schedules: Parameters<Schedule>[] = [];
	await armWorkflowTerminalReconciliation(
		"workflow-started-1",
		async (...args) => schedules.push(args),
	);
	assert.equal(schedules.length, 1);
	const [delay, method, input, options] = schedules[0]!;
	assert.ok(delay > 0 && delay * 1000 < WORKFLOW_RETRY_OWNERSHIP_MS);
	assert.equal(method, "reconcileChatWorkflowTerminal");
	assert.deepEqual(input, {
		workflowInstanceId: "workflow-started-1",
		attempt: 0,
	});
	assert.ok(options.idempotent);
	assert.ok(options.retry.maxAttempts > 1);
	await armWorkflowTerminalReconciliation(
		"workflow-started-schedule-fails",
		async () => {
			throw new Error("scheduler unavailable");
		},
	);
}

// A turn that dies after admission must never leave the conversation silent.
{
	const notice = turnFailureNoticeText("Error: MCP sync in failure\n  at boot");
	assert.match(notice, /MCP sync in failure/);
	// Flattened: a raw multi-line stack in a chat bubble is noise.
	assert.ok(!notice.includes("\n"));
}

{
	const secret = "synthetic".repeat(8);
	for (const error of [
		`Provider failed: Bearer ${secret}`,
		`Provider failed: password=${secret}`,
		`Request failed: https://example.com/?access_token=${secret}`,
		`Inference daily budget exhausted for tedi; Bearer ${secret}`,
		`${"x".repeat(270)} Bearer ${secret}`,
	]) {
		const notice = turnFailureNoticeText(error);
		assert.ok(!notice.includes(secret.slice(0, 16)));
		assert.match(notice, /__TEDIX_REDACTED__/);
	}
}

for (const error of [
	"Inference daily budget exhausted for 2026-07-22 (900000/1000000 tokens)",
	"daily inference budget exhausted for this tedi",
	"daily inference token budget exhausted mid-turn (1000000/1000000 tokens)",
	"background inference budget exhausted for 2026-07-22",
	"Error: DAILY INFERENCE BUDGET IS EXHAUSTED",
]) {
	const notice = turnFailureNoticeText(error);
	assert.match(notice, /reset/i, error);
}

for (const error of [
	"daily budget service unavailable",
	"inference budget service unavailable",
	"Inference daily budget check failed: transport timeout",
	"daily inference token budget lookup failed",
	"retry budget exhausted",
	"Browser daily budget exhausted for 2026-07-22",
	"daily inference budget is not exhausted; service unavailable",
]) {
	const notice = turnFailureNoticeText(error);
	assert.ok(notice.includes(error));
	assert.doesNotMatch(notice, /reset/i, error);
}

{
	// Long errors are clipped so the thread stays readable; the ledger keeps the full text.
	const notice = turnFailureNoticeText("x".repeat(900));
	assert.ok(notice.length < 400);
	assert.ok(notice.includes("xxx"));
}

{
	// Never render an empty reason.
	assert.match(turnFailureNoticeText("   "), /unknown error/);
}
