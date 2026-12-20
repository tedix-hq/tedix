/**
 * Facet-fleet Analytics Engine observability. Console lines get sampled away
 * under load, so AE datapoints are the queryable record for facet latency and
 * dangling-turn counts: every facet turn path emits on BOTH outcomes, and
 * emission is fail-soft (never throws into a turn).
 */
import assert from "node:assert/strict";
import { BillingAdmissionError } from "./billing-policy-denial";
import {
	CONVERSATION_TURN_DEADLINE_MESSAGE,
	runtimeErrorWorkflowResult,
} from "./runtime-error-settlement";
import { facetRunnerProbe, tediDo } from "../test/tedi-do";

// --- emission is fail-soft behind an optional binding ---
{
	const written: unknown[] = [];
	tediDo({
		state: { tediId: "tedi-1" },
		env: {
			RUNTIME_ANALYTICS: {
				writeDataPoint: (point: unknown) => written.push(point),
			},
		},
	}).emitFacetTurnDatapoint({ surface: "mcp", outcome: "complete" });
	assert.equal(written.length, 1);
	for (const env of [
		{},
		{
			RUNTIME_ANALYTICS: {
				writeDataPoint() {
					throw new Error("AE unavailable");
				},
			},
		},
	]) {
		tediDo({ state: {}, env }).emitFacetTurnDatapoint({
			surface: "mcp",
			outcome: "complete",
		});
	}
}

// --- every facet surface emits a complete AND an error datapoint ---
const conversationInput = {
	sessionKey: "main",
	guardedUserText: "hello",
	userTs: 1,
	system: "SYSTEM",
	runId: "run-1",
	maxSteps: 8,
	tools: {},
};
const streamInput = {
	sessionKey: "main",
	userText: "hello",
	userTs: 1,
	system: "SYSTEM",
	runId: "run-1",
	maxSteps: 8,
	tools: {},
	onDelta() {},
};
const done = JSON.stringify({
	kind: "done",
	requestId: "r",
	text: "answer",
	turnCount: 1,
	turnMs: 1,
});
const surfaces: Array<{
	surface: string;
	run: (probe: ReturnType<typeof facetRunnerProbe>) => Promise<unknown>;
}> = [
	{
		surface: "mcp",
		run: (probe) =>
			probe.agent.runConversationFacetTurn({
				...conversationInput,
				surface: "mcp",
			}),
	},
	{
		surface: "email",
		run: (probe) =>
			probe.agent.runConversationFacetTurn({
				...conversationInput,
				surface: "email",
			}),
	},
	{
		surface: "sse",
		run: (probe) => probe.agent.streamConversationFacetTurn(streamInput),
	},
	{
		surface: "judge",
		run: (probe) =>
			probe.agent.runJudgeFacetTurn({
				sessionKey: "evidence:judge:1",
				runId: "judge-run-1",
				guardedUserText: "claim",
				userTs: 1,
			}),
	},
];
for (const { surface, run } of surfaces) {
	for (const fail of [false, true]) {
		const probe = facetRunnerProbe({ fail, stream: [done] });
		await run(probe);
		assert.deepEqual(
			probe.datapoints.map((point) => [point.surface, point.outcome]),
			[[surface, fail ? "error" : "complete"]],
			`${surface} ${fail ? "error" : "complete"}`,
		);
	}
}

// A deployment reset reacquires the facet once, keeping the original submission ID.
for (const { resetAt, retrySucceeds, submissionId } of [
	{ resetAt: "run", retrySucceeds: true, submissionId: "run-1:segment:3" },
	{ resetAt: "run", retrySucceeds: false, submissionId: "run-1:segment:3" },
	{ resetAt: "open", retrySucceeds: true, submissionId: "run-1:segment:3" },
	{ resetAt: "open", retrySucceeds: true, submissionId: undefined },
]) {
	let stubs = 0;
	let newCodeReady = false;
	const submissions: (string | undefined)[] = [];
	const warnings: unknown[] = [];
	const reset = "Durable Object reset because its code was updated.";
	const resetError = new Error(reset);
	resetError.name = "DurableObjectResetError";
	const probe = facetRunnerProbe({
		fields: {
			async subAgent() {
				const first = ++stubs === 1;
				if (resetAt === "open" && !newCodeReady) {
					if (first)
						setTimeout(() => {
							newCodeReady = true;
						}, 0);
					throw resetError;
				}
				return {
					completedTurnCount: () => 1,
					async runConfiguredConversationTurn(input: {
						durableSubmissionId?: string;
					}) {
						submissions.push(input.durableSubmissionId);
						if (resetAt === "run" && (first || !retrySucceeds))
							throw resetError;
						return {
							priorTurnCount: 1,
							result: {
								assistantText: "answer",
								requestId: "r",
								turnCount: 2,
								turnMs: 1,
							},
						};
					},
				};
			},
		},
	});
	const warn = console.warn;
	console.warn = (event: unknown) => warnings.push(event);
	try {
		const result = await probe.agent.runConversationFacetTurn({
			...conversationInput,
			surface: "mcp",
			durableSubmissionId: submissionId,
			...(submissionId
				? {}
				: {
						images: [
							{
								kind: "base64",
								data: "aW1hZ2U=",
								mediaType: "image/png",
								fileName: "attachment.png",
							},
						],
					}),
		});
		assert.deepEqual(
			submissions,
			resetAt === "open" ? [submissionId] : [submissionId, submissionId],
		);
		assert.equal(stubs, 2);
		assert.equal(result.turnError, retrySucceeds ? null : reset);
		assert.equal(result.assistantText, retrySucceeds ? "answer" : "");
		assert.deepEqual(
			warnings.map((event) => (event as { event: string }).event),
			retrySucceeds ? [] : ["tedi.facet.conversation_turn_failed"],
		);
	} finally {
		console.warn = warn;
	}
}

// An unresponsive RPC cannot hold the parent past the deadline or finish a receipt.
{
	const errorEvents: Array<Record<string, unknown>> = [];
	let facetDeadline: number | undefined;
	const controller = new AbortController();
	const probe = facetRunnerProbe({
		fields: {
			activeTurnAborts: new Map([[conversationInput.runId, controller]]),
			async subAgent() {
				return {
					async runConfiguredConversationTurn(
						_input: unknown,
						deadlineAt: number,
					) {
						facetDeadline = deadlineAt;
						return new Promise(() => {});
					},
				};
			},
			actionReceiptJournal: {
				finish() {
					assert.fail("Timed-out facet must not seal a successful receipt");
				},
			},
		},
	});
	// Place the delegation deadline just inside its settlement grace.
	const { error } = console;
	console.error = (event: Record<string, unknown>) => errorEvents.push(event);
	try {
		const budgetDeadline = Date.now() - 4900;
		const result = await probe.agent.runConversationFacetTurn({
			...conversationInput,
			surface: "mcp",
			delegationBudget: { deadlineAt: budgetDeadline },
		});
		assert.equal(result.turnError, CONVERSATION_TURN_DEADLINE_MESSAGE);
		assert.equal(facetDeadline, budgetDeadline + 5000);
		assert.equal(controller.signal.aborted, true);
		assert.equal(
			runtimeErrorWorkflowResult(new Error(result.turnError!))?.stopReason,
			"runtime_error",
		);
		const log = errorEvents.find(
			(event) => event.event === "tedi.facet.conversation_turn_failed",
		);
		assert.equal(log?.stage, "run_turn");
		assert.equal(log?.errorName, "TimeoutError");
		assert.equal(log?.reason, "turn_deadline");
		assert.equal(typeof log?.wallMs, "number");
		assert.equal(
			probe.agent.activeFacetTurnTools.has(conversationInput.runId),
			false,
		);
	} finally {
		console.error = error;
	}
}

// A billing denial is a policy outcome: the turn failure logs at warn, not error.
{
	const logged: [string, unknown][] = [];
	const probe = facetRunnerProbe({
		fields: {
			async subAgent() {
				return {
					completedTurnCount: () => 1,
					async runConfiguredConversationTurn() {
						throw new BillingAdmissionError(
							"monthly_credit_limit_reached",
							"Inference blocked by billing policy: monthly_credit_limit_reached",
						);
					},
				};
			},
		},
	});
	const { warn, error } = console;
	console.warn = (event: unknown) => logged.push(["warn", event]);
	console.error = (event: unknown) => logged.push(["error", event]);
	try {
		const result = await probe.agent.runConversationFacetTurn({
			...conversationInput,
			surface: "mcp",
		});
		assert.ok(result.turnError);
		assert.deepEqual(
			logged
				.filter(
					([, event]) =>
						(event as { event?: string })?.event ===
						"tedi.facet.conversation_turn_failed",
				)
				.map(([level]) => level),
			["warn"],
		);
	} finally {
		console.warn = warn;
		console.error = error;
	}
}

// --- SSE's non-throwing error returns also emit ---
for (const [stream, errorClass] of [
	[
		[JSON.stringify({ kind: "error", message: "boom" })],
		"FacetStreamErrorFrame",
	],
	[
		[JSON.stringify({ kind: "delta", text: "partial" })],
		"FacetStreamNoTerminalFrame",
	],
] as const) {
	const probe = facetRunnerProbe({ stream: [...stream] });
	const result = await probe.agent.streamConversationFacetTurn(streamInput);
	assert.ok(result.turnError);
	assert.deepEqual(
		probe.datapoints.map((point) => [point.outcome, point.errorClass]),
		[["error", errorClass]],
	);
}

// --- dangling-turn detection emits a fail-soft datapoint ---
{
	const written: unknown[] = [];
	const staleUserTurn = {
		role: "user",
		content: "still waiting",
		sessionKey: "main",
		ts: Date.now() - 60 * 60 * 1000,
	};
	for (const writeDataPoint of [
		(point: unknown) => written.push(point),
		() => {
			throw new Error("AE unavailable");
		},
	]) {
		tediDo({
			state: { tediId: "tedi-1" },
			env: { RUNTIME_ANALYTICS: { writeDataPoint } },
			sessionRepo: { latestMessageHeader: () => staleUserTurn },
		}).logDanglingTurnIfAny("main", "runDurableChatTurn");
	}
	assert.equal(written.length, 1);
}
