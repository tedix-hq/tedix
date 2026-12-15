import assert from "node:assert/strict";
import { BillingAdmissionError } from "./billing-reservation-client";
import {
	activeBudgetPause,
	BUDGET_PAUSE_MS,
	buildCronBudgetSuppression,
	CRON_BUDGET_SUPPRESSION_STORAGE_KEY,
	cronSuppressionReason,
	recordMonthlyLimitPause,
	shouldSuppressCronForBudget,
} from "./cron-budget-control";
import { tediLogRef } from "./turn-trigger";
import { memoryStorage, tediDo } from "../test/tedi-do";

const now = Date.parse("2026-07-22T17:30:00.000Z");

const reason =
	"Inference blocked by billing policy: monthly_credit_limit_reached";
const suppression = buildCronBudgetSuppression(reason, now);
assert.deepEqual(suppression, { resetAtMs: now + BUDGET_PAUSE_MS, reason });
assert.equal(shouldSuppressCronForBudget(suppression, now + 1), true);
assert.equal(
	shouldSuppressCronForBudget(suppression, suppression.resetAtMs),
	false,
	"the pause lapses after an hour, so a top-up resumes work",
);
assert.equal(
	shouldSuppressCronForBudget(
		{ resetAtMs: undefined, reason } as never,
		now + 1,
	),
	false,
	"a marker without its expiry never pauses scheduled work",
);

// A billing-policy denial is deterministic for the request: it pauses later
// cron fires instead of starting turns that fail the same way.
assert.equal(
	cronSuppressionReason({
		text: "blocked",
		stopReason: "billing_policy_denied",
		error: "Inference blocked by billing policy: entitlement_inactive",
		billingCode: "entitlement_inactive",
	}),
	"Inference blocked by billing policy: entitlement_inactive",
);
assert.equal(
	cronSuppressionReason({
		text: "boom",
		stopReason: "runtime_error",
		error: "boom",
	}),
	null,
	"a transient runtime fault never suppresses scheduled work",
);

// Only a monthly limit pauses the tedi; a member's own cap does not.
{
	const storage = memoryStorage();
	await recordMonthlyLimitPause(
		storage,
		new BillingAdmissionError(
			"member_monthly_credit_cap_reached",
			"Inference blocked by billing policy: member_monthly_credit_cap_reached",
		),
		now,
	);
	assert.equal(await activeBudgetPause(storage, now), null);
	await recordMonthlyLimitPause(storage, new Error(reason), now);
	await recordMonthlyLimitPause(storage, new Error(reason), now + 60_000);
	assert.equal(
		(await activeBudgetPause(storage, now + 60_000))?.resetAtMs,
		now + BUDGET_PAUSE_MS,
		"a later denial does not extend an active pause",
	);
}

// While the monthly limit refuses the tedi, a wake ends before its facet
// opens; a person's turn still reaches admission for the real answer.
{
	const storage = memoryStorage();
	const impl: string[] = [];
	const logs: Array<Record<string, unknown>> = [];
	const agent = tediDo({
		ctx: { storage },
		state: { tediId: "tedi-1" },
		facetWorkflowTurns: { run: (_id: string, run: () => unknown) => run() },
		keepAliveWhile: (run: () => unknown) => run(),
		async ensureIdentity() {},
		async acceptRuntimeTurn() {},
		sessionRepo: { findTurnByIdempotencyKey: () => null },
		async runFacetWorkflowTurnImpl(input: { runId: string }) {
			impl.push(input.runId);
			throw new BillingAdmissionError(
				"monthly_credit_limit_reached",
				`${reason} — Credits renew on August 1, 2026 (UTC).`,
			);
		},
	});
	const wake = (runId: string) => ({
		runId,
		sessionKey: "commitments:tedi-1",
		userText: "An existing commitment changed.",
		userTs: 1,
		conversationId: "tedi-1:commitments",
		clientRequestId: runId,
	});
	const originalError = console.error;
	const originalWarn = console.warn;
	console.error = (entry: Record<string, unknown>) => logs.push(entry);
	console.warn = (entry: Record<string, unknown>) => logs.push(entry);
	try {
		await assert.rejects(
			agent.runFacetWorkflowTurn(wake("wake-1")),
			/monthly_credit_limit_reached/,
		);
		await assert.rejects(
			agent.runFacetWorkflowTurn(wake("wake-2")),
			/^Error: Paused until .* monthly_credit_limit_reached — Credits renew/,
		);
		await assert.rejects(
			agent.runFacetWorkflowTurn({
				...wake("person-1"),
				sessionKey: "agent:main:main",
				actingUserId: "user-1",
			}),
			/monthly_credit_limit_reached/,
		);
	} finally {
		console.error = originalError;
		console.warn = originalWarn;
	}
	assert.deepEqual(impl, ["wake-1", "person-1"]);
	assert.deepEqual(
		logs.map(({ event, trigger, tediRef }) => ({ event, trigger, tediRef })),
		[
			{
				event: "tedi.facet.budget_stopped",
				trigger: "source_wake",
				tediRef: tediLogRef("tedi-1"),
			},
			{
				event: "tedi.facet.budget_paused",
				trigger: "source_wake",
				tediRef: tediLogRef("tedi-1"),
			},
			{
				event: "tedi.facet.budget_stopped",
				trigger: "person",
				tediRef: tediLogRef("tedi-1"),
			},
		],
	);
	assert.ok(storage.data.has(CRON_BUDGET_SUPPRESSION_STORAGE_KEY));
}
