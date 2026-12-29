import "../test/mocked-core-store";
import assert from "node:assert/strict";
import { BillingAdmissionError } from "./billing-policy-denial";
import {
	activeBudgetPause,
	BUDGET_PAUSE_MS,
	cronSuppressionReason,
	recordBudgetPause,
	shouldSuppressCronForBudget,
} from "./cron-budget-control";
import { tediLogRef } from "./turn-trigger";
import { memoryStorage, tediDo } from "../test/tedi-do";

const now = Date.parse("2026-07-22T17:30:00.000Z");

const reason =
	"Inference blocked by billing policy: monthly_credit_limit_reached";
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

// A monthly limit pauses the tedi; a member's own cap does not.
{
	const { kv } = memoryStorage();
	recordBudgetPause(
		kv,
		new BillingAdmissionError(
			"member_monthly_credit_cap_reached",
			"Inference blocked by billing policy: member_monthly_credit_cap_reached",
		),
		now,
	);
	assert.equal(activeBudgetPause(kv, now), null);
	recordBudgetPause(kv, new Error(reason), now);
	recordBudgetPause(kv, new Error(reason), now + 60_000);
	const expiry = now + BUDGET_PAUSE_MS;
	assert.equal(activeBudgetPause(kv, expiry - 1)?.reason, reason);
	assert.equal(
		activeBudgetPause(kv, expiry),
		null,
		"a repeat denial does not extend the pause",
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
	let ownModelAvailable = false;
	let releaseChecks!: () => void;
	const checksHeld = new Promise<void>((resolve) => {
		releaseChecks = resolve;
	});
	const env = {
		API_SERVICE: {
			async fetch(request: Request) {
				creditChecks += 1;
				await checksHeld;
				const body = await request.json<{ json?: { modelRef?: string } }>();
				return Response.json({
					json: creditsRestored
						? { allowed: true }
						: ownModelAvailable &&
							  body.json?.modelRef === "gateway/own-ai/model"
							? { allowed: true, ownModelOnly: true }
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
			async ensureModelPolicy() {},
			modelOverrideForSurface: () =>
				tediId === "tedi-1" && ownModelAvailable
					? { modelRef: "gateway/own-ai/model" }
					: undefined,
			async acceptRuntimeTurn() {},
			sessionRepo: { findTurnByIdempotencyKey: () => null },
			async runFacetWorkflowTurnImpl(
				input: { runId: string },
				_completionText: string | undefined,
				ownModelRef?: string,
			) {
				impl.push(input.runId);
				if (ownModelRef)
					return {
						text: ownModelRef,
						stopReason: "own_model_only",
						toolCalls: [],
					};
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
		// A fixed own model can answer during an existing monthly pause.
		ownModelAvailable = true;
		assert.equal(
			(await first.runFacetWorkflowTurn(wake("tedi-1", "wake-own"))).text,
			"gateway/own-ai/model",
		);
		assert.ok(activeBudgetPause(first.ctx.storage.kv, clock));
		// A usage reset or top-up restores credits inside the pause: the next
		// wake lifts it and runs.
		creditsRestored = true;
		clock += 60_000;
		assert.ok(activeBudgetPause(first.ctx.storage.kv, clock));
		await first.runFacetWorkflowTurn(wake("tedi-1", "wake-6"));
		assert.equal(activeBudgetPause(first.ctx.storage.kv, clock), null);
	} finally {
		Date.now = originalNow;
		console.error = originalError;
		console.warn = originalWarn;
	}
	assert.deepEqual(impl, ["person-1", "wake-own", "wake-6"]);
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

// An inactive subscription pauses this tedi's wakes at once and past the next
// hourly fire, so they stop failing on the hour; a person's completed turn
// lifts the pause.
{
	const impl: string[] = [];
	const logs: unknown[] = [];
	let inactive = true;
	const inactiveReason =
		"Inference blocked by billing policy: entitlement_inactive";
	const agent = tediDo({
		env: {},
		ctx: { storage: memoryStorage() },
		state: { tediId: "tedi-1", orgId: "org-1" },
		facetWorkflowTurns: { run: (_id: string, run: () => unknown) => run() },
		keepAliveWhile: (run: () => unknown) => run(),
		async ensureIdentity() {},
		async acceptRuntimeTurn() {},
		sessionRepo: { findTurnByIdempotencyKey: () => null },
		async runFacetWorkflowTurnImpl(input: { runId: string }) {
			impl.push(input.runId);
			if (!inactive)
				return { text: "Done.", stopReason: "stop", toolCalls: [] };
			throw new BillingAdmissionError("entitlement_inactive", inactiveReason);
		},
	});
	const turn = (runId: string, person = false) => ({
		runId,
		sessionKey: person ? "agent:main:main" : "commitments:tedi-1",
		userText: "An existing commitment changed.",
		userTs: 1,
		conversationId: "tedi-1:commitments",
		clientRequestId: runId,
		...(person ? { actingUserId: "user-1" } : {}),
	});
	const kv = agent.ctx.storage.kv;
	const originalNow = Date.now;
	const originalWarn = console.warn;
	const originalError = console.error;
	let clock = now;
	Date.now = () => clock;
	console.warn = (entry: unknown) => logs.push(entry);
	console.error = (entry: unknown) => logs.push(entry);
	try {
		await assert.rejects(
			agent.runFacetWorkflowTurn(turn("wake-1")),
			/entitlement_inactive/,
		);
		const nextDay = now + 24 * 60 * 60 * 1000;
		assert.equal(activeBudgetPause(kv, nextDay), null);
		clock = nextDay - 1;
		await assert.rejects(
			agent.runFacetWorkflowTurn(turn("wake-2")),
			/Paused until .* entitlement_inactive/,
		);
		inactive = false;
		await agent.runFacetWorkflowTurn(turn("person-1", true));
		await agent.runFacetWorkflowTurn(turn("wake-3"));
	} finally {
		Date.now = originalNow;
		console.warn = originalWarn;
		console.error = originalError;
	}
	assert.deepEqual(impl, ["wake-1", "person-1", "wake-3"]);
	assert.deepEqual(logs, [], "a refused wake raises no failure alarm");
}
