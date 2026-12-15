import assert from "node:assert/strict";
import { BillingAdmissionError } from "./billing-reservation-client";
import {
	activeBudgetPause,
	BUDGET_PAUSE_MS,
	buildCronBudgetSuppression,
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
	const { kv } = memoryStorage();
	recordMonthlyLimitPause(
		kv,
		new BillingAdmissionError(
			"member_monthly_credit_cap_reached",
			"Inference blocked by billing policy: member_monthly_credit_cap_reached",
		),
		now,
	);
	assert.equal(activeBudgetPause(kv, now), null);
	recordMonthlyLimitPause(kv, new Error(reason), now);
	recordMonthlyLimitPause(kv, new Error(reason), now + 60_000);
	assert.equal(
		activeBudgetPause(kv, now + 60_000)?.resetAtMs,
		now + BUDGET_PAUSE_MS,
		"a later denial does not extend an active pause",
	);
}

// While the organization's credits are used up, no wake of any tedi opens a
// facet, also after a tedi's pause lapses; overlapping wakes log one
// budget_stopped line per tedi per hour. A person's turn still reaches
// admission for the real answer.
{
	const impl: string[] = [];
	const logs: Array<Record<string, unknown>> = [];
	let creditChecks = 0;
	let creditsRestored = false;
	let releaseChecks!: () => void;
	const checksHeld = new Promise<void>((resolve) => {
		releaseChecks = resolve;
	});
	const env = {
		API_SERVICE: {
			async fetch() {
				creditChecks += 1;
				await checksHeld;
				return Response.json({
					json: creditsRestored
						? { allowed: true }
						: {
								allowed: false,
								code: "monthly_credit_limit_reached",
								message: "Credits and caps renew on August 1, 2026 (UTC).",
							},
				});
			},
		},
	};
	const agentFor = (tediId: string) =>
		tediDo({
			env,
			ctx: { storage: memoryStorage() },
			state: { tediId, orgId: "org-1" },
			facetWorkflowTurns: { run: (_id: string, run: () => unknown) => run() },
			keepAliveWhile: (run: () => unknown) => run(),
			async ensureIdentity() {},
			async acceptRuntimeTurn() {},
			sessionRepo: { findTurnByIdempotencyKey: () => null },
			async runFacetWorkflowTurnImpl(input: { runId: string }) {
				impl.push(input.runId);
				if (creditsRestored)
					return { text: "Done.", stopReason: "stop", toolCalls: [] };
				throw new BillingAdmissionError(
					"monthly_credit_limit_reached",
					`${reason} — Credits renew on August 1, 2026 (UTC).`,
				);
			},
		});
	const wake = (tediId: string, runId: string) => ({
		runId,
		sessionKey: `commitments:${tediId}`,
		userText: "An existing commitment changed.",
		userTs: 1,
		conversationId: `${tediId}:commitments`,
		clientRequestId: runId,
	});
	const first = agentFor("tedi-1");
	const second = agentFor("tedi-2");
	const originalNow = Date.now;
	const originalError = console.error;
	const originalWarn = console.warn;
	let clock = now;
	Date.now = () => clock;
	console.error = (entry: Record<string, unknown>) => logs.push(entry);
	console.warn = (entry: Record<string, unknown>) => logs.push(entry);
	try {
		// Two overlapping wakes of one tedi, and a wake of another tedi.
		const overlapping = Promise.allSettled([
			first.runFacetWorkflowTurn(wake("tedi-1", "wake-1")),
			first.runFacetWorkflowTurn(wake("tedi-1", "wake-2")),
			second.runFacetWorkflowTurn(wake("tedi-2", "wake-3")),
		]);
		for (let tick = 0; creditChecks < 3 && tick < 100; tick += 1)
			await new Promise((resolve) => setTimeout(resolve, 0));
		releaseChecks();
		assert.equal(creditChecks, 3, "every wake checked credits first");
		for (const result of await overlapping) {
			assert.equal(result.status, "rejected");
			assert.match(
				String((result as PromiseRejectedResult).reason),
				/monthly_credit_limit_reached — Credits and caps renew/,
			);
		}
		// Inside the pause the credit check still answers, with its own renewal
		// text; after it lapses, the check refuses again.
		await assert.rejects(
			first.runFacetWorkflowTurn(wake("tedi-1", "wake-4")),
			/monthly_credit_limit_reached — Credits and caps renew/,
		);
		assert.equal(creditChecks, 4);
		clock = now + BUDGET_PAUSE_MS;
		await assert.rejects(
			first.runFacetWorkflowTurn(wake("tedi-1", "wake-5")),
			/monthly_credit_limit_reached/,
		);
		assert.equal(creditChecks, 5);
		await assert.rejects(
			first.runFacetWorkflowTurn({
				...wake("tedi-1", "person-1"),
				sessionKey: "agent:main:main",
				actingUserId: "user-1",
			}),
			/monthly_credit_limit_reached/,
		);
		// A usage reset or top-up restores credits inside the pause: the next
		// wake lifts it and runs.
		creditsRestored = true;
		clock += 60_000;
		assert.ok(activeBudgetPause(first.ctx.storage.kv, clock));
		const resumed = await first.runFacetWorkflowTurn(wake("tedi-1", "wake-6"));
		assert.equal(resumed.text, "Done.");
		assert.equal(activeBudgetPause(first.ctx.storage.kv, clock), null);
	} finally {
		Date.now = originalNow;
		console.error = originalError;
		console.warn = originalWarn;
	}
	assert.deepEqual(
		impl,
		["person-1", "wake-6"],
		"only the person's turn opened a facet until credits were restored",
	);
	assert.deepEqual(
		logs.map(({ event, trigger, tediRef }) => ({ event, trigger, tediRef })),
		[
			["tedi.facet.budget_stopped", "source_wake", "tedi-1"],
			["tedi.facet.budget_paused", "source_wake", "tedi-1"],
			["tedi.facet.budget_stopped", "source_wake", "tedi-2"],
			["tedi.facet.budget_paused", "source_wake", "tedi-1"],
			["tedi.facet.budget_stopped", "source_wake", "tedi-1"],
			["tedi.facet.budget_stopped", "person", "tedi-1"],
		].map(([event, trigger, tediId]) => ({
			event,
			trigger,
			tediRef: tediLogRef(tediId),
		})),
	);
}
