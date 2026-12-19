import assert from "node:assert/strict";
import type { TediRuntimeEvent } from "@tedix/api-contract/schemas/cognitive-runtime";
import type { HttpPlatformClient } from "./brain/platform-client";
import { mirrorFailedTurnToLedger, mirrorTurnToLedger } from "./ledger-mirror";
import { ledgerMessageForRead } from "./ledger-reader";
import {
	buildRunId,
	isEphemeralSession,
	parseRunSurface,
} from "./ledger-turn-identity";

const TEDI = "5eed0042-0000-4000-8000-000000000042";
const turn = {
	tediId: TEDI,
	conversationId: `${TEDI}:agent:main:main`,
	runId: buildRunId(TEDI, "client-turn"),
	userTurn: { content: "hi", ts: 1700000000000 },
	assistantTurn: { content: "hello", ts: 1700000001000 },
};
const { assistantTurn, ...failedTurn } = turn;

function ledger(beforeWrite?: (event: TediRuntimeEvent) => void) {
	const events: TediRuntimeEvent[] = [];
	const platform = {
		async recordRuntimeEvent(event: TediRuntimeEvent) {
			beforeWrite?.(event);
			events.push(event);
		},
	} as unknown as HttpPlatformClient;
	return { platform, events };
}

assert.equal(
	buildRunId(TEDI, " <mail:id  with spaces> ", "mcp"),
	`${TEDI}:mcp:mail_id_with_spaces`,
);
assert.equal(turn.runId, `${TEDI}:chat:client-turn`);
assert.throws(() => buildRunId(TEDI, " <> "), /empty turnKey/);
assert.equal(isEphemeralSession("__throwaway:smoke"), true);
assert.equal(isEphemeralSession("__test:validation"), true);
assert.equal(isEphemeralSession("agent:__throwaway:main"), false);
assert.equal(isEphemeralSession(undefined), false);

// A replay, including a legacy isolate run, must use the same keys even when
// the turn timestamps change. The API deduplicates writes by those keys.
for (const runId of [turn.runId, `${TEDI}:isolate:client-turn`]) {
	const first = ledger();
	const replay = ledger();
	await mirrorTurnToLedger({ ...turn, platform: first.platform, runId });
	await mirrorTurnToLedger({
		...turn,
		platform: replay.platform,
		runId: buildRunId(TEDI, "client-turn", parseRunSurface(runId)),
		userTurn: { ...turn.userTurn, ts: turn.userTurn.ts + 1000 },
		assistantTurn: { ...assistantTurn, ts: assistantTurn.ts + 1000 },
	});
	assert.deepEqual(
		first.events.map(({ kind, id }) => [kind, id]),
		[
			["message.received", `${runId}:0`],
			["run.started", `${runId}:1`],
			["message.completed", `${runId}:2`],
			["run.completed", `${runId}:3`],
		],
	);
	assert.deepEqual(
		replay.events.map(({ id }) => id),
		first.events.map(({ id }) => id),
	);
}

// A transient terminal write is retried with the same key, without replaying
// the rest of the turn or handing off a terminal that has already landed.
{
	const terminalIds: string[] = [];
	const { platform, events } = ledger((event) => {
		if (event.kind !== "run.completed") return;
		terminalIds.push(event.id);
		if (terminalIds.length < 3) throw new Error("transient 503");
	});
	const dropped: TediRuntimeEvent[] = [];
	await mirrorTurnToLedger({
		...turn,
		platform,
		onTerminalDrop: (event) => {
			dropped.push(event);
		},
	});
	const terminalId = `${turn.runId}:3`;
	assert.deepEqual(terminalIds, [terminalId, terminalId, terminalId]);
	assert.equal(events.at(-1)?.id, terminalId);
	assert.equal(events.length, 4);
	assert.deepEqual(dropped, []);
}

{
	const { platform, events } = ledger();
	await mirrorTurnToLedger({
		...turn,
		platform,
		durableCodePause: {
			executionId: "exec-1",
			pending: [
				{
					args: { path: "/proof.txt" },
					connector: "workspace",
					executionId: "exec-1",
					method: "write_file",
					seq: 0,
				},
			],
		},
	});
	assert.equal(events.at(-1)?.kind, "approval.requested");
	assert.ok(!events.some(({ kind }) => kind === "run.completed"));
}

// Voice notes must remain renderable from the ledger, with the request trace
// attached to each event and usage and stop reason available to run readers.
{
	const { platform, events } = ledger();
	const attachment = {
		content: "data:audio/wav;base64,UklGRg==",
		fileName: "voice.wav",
		mimeType: "audio/wav",
		type: "audio",
	} as const;
	const traceId = "a847d3db-6130-4136-b3cc-7bc6eb6de030";
	await mirrorTurnToLedger({
		...turn,
		platform,
		traceId,
		userTurn: { ...turn.userTurn, attachments: [attachment] },
		tokensUsed: 2450,
		stopReason: "step_ceiling",
	});
	assert.deepEqual(
		events.find(({ kind }) => kind === "message.received")?.payload
			?.attachments,
		[attachment],
	);
	assert.ok(
		events.every((event) => event.runtime?.metadata?.traceId === traceId),
	);
	assert.deepEqual(
		events.find(({ kind }) => kind === "run.completed")?.payload,
		{ tokensUsed: 2450, stopReason: "step_ceiling" },
	);
}

{
	const { platform, events } = ledger();
	await mirrorTurnToLedger({ ...turn, platform, tokensUsed: null });
	const terminal = events.find(({ kind }) => kind === "run.completed");
	assert.ok(terminal);
	assert.ok(!Object.hasOwn(terminal.payload ?? {}, "tokensUsed"));
}

// Keep the distinction between an absent assistant turn, blank prose, and
// actual fallback text: a failed turn must never invent an assistant message.
const observationFailure =
	"workflow errored before terminal: Computer execution status read failed: workstation job observation unavailable";
const recovery = {
	rootRequestId: "recovery-root",
	incidentId: "recovery-incident",
	reason: "attempts_exhausted",
	attempts: 3,
	partialTextLength: 0,
};
{
	const { platform, events } = ledger();
	await mirrorFailedTurnToLedger({
		...failedTurn,
		platform,
		error: "setup_error: AI Gateway BYOK not configured",
	});
	assert.deepEqual(
		events.map(({ kind }) => kind),
		["message.received", "run.started", "run.failed"],
	);
	assert.equal(events[0]?.payload?.content, turn.userTurn.content);
	assert.equal(events[2]?.id, `${turn.runId}:2`);
	assert.equal(
		events[2]?.payload?.error,
		"setup_error: AI Gateway BYOK not configured",
	);
}

for (const { error, assistant, reason } of [
	{ error: observationFailure, reason: undefined },
	{
		error: "empty_assistant_message",
		assistant: "   ",
		reason: "empty_message",
	},
	{
		error: "empty_assistant_message",
		assistant: assistantTurn.content,
		reason: "llm_error",
	},
	{
		error: "Durable Object reset because its code was updated",
		reason: "runtime_dropped",
	},
	{ error: "isolate exceeded its memory limit", reason: "runtime_dropped" },
	{ error: `provider quoted: ${observationFailure}`, reason: "llm_error" },
	{ error: `${observationFailure}_lookalike`, reason: "llm_error" },
	{
		error: `${observationFailure}; diagnostics_lookalike={}`,
		reason: "llm_error",
	},
]) {
	const { platform, events } = ledger();
	await mirrorFailedTurnToLedger({
		...failedTurn,
		platform,
		error,
		assistantTurn:
			assistant === undefined
				? undefined
				: { ...assistantTurn, content: assistant },
	});
	const terminal = events.find(({ kind }) => kind === "run.failed");
	assert.ok(terminal, error);
	assert.equal(terminal.payload?.reason, reason, error);
	if (assistant === "   ") {
		assert.ok(!events.some(({ kind }) => kind === "message.completed"));
	}
}

// A long observation failure is not an LLM error, even when diagnostics
// contain runtime/model error terms. Check the native payload before JSON
// serialization could erase a mistakenly present `reason: undefined`.
{
	const { platform, events } = ledger();
	const clippedError =
		`${observationFailure}; diagnostics={"detail":"out of memory; empty_assistant_message","padding":"`.padEnd(
			2000,
			"x",
		);
	const error = `${clippedError}extra"}`;
	await mirrorFailedTurnToLedger({ ...turn, platform, error });
	assert.deepEqual(
		events.find(({ kind }) => kind === "message.completed")?.payload,
		{
			role: "assistant",
			content: assistantTurn.content,
			error: clippedError,
			status: "failed",
		},
	);
	const terminal = events.at(-1);
	assert.equal(terminal?.kind, "run.failed");
	assert.equal(terminal?.id, `${turn.runId}:3`);
	assert.deepEqual(terminal?.payload, { error: clippedError });
}

// Recovery exhaustion takes precedence over the underlying failure category.
// A dropped failed-run event must still reach the durable outbox intact.
{
	const dropped: TediRuntimeEvent[] = [];
	let attempted: TediRuntimeEvent | undefined;
	const { platform } = ledger((event) => {
		if (event.kind === "run.failed") {
			attempted = event;
			throw new Error("ledger unavailable");
		}
	});
	await mirrorFailedTurnToLedger({
		...failedTurn,
		platform,
		error: observationFailure,
		recovery,
		onTerminalDrop: (event) => {
			dropped.push(event);
		},
	});
	assert.ok(attempted);
	assert.deepEqual(dropped, [attempted]);
	assert.deepEqual(dropped[0]?.payload, {
		error: observationFailure,
		reason: "recovery_exhausted",
		recovery,
	});
}

// Raw write and outbox errors must not log private data. Only the terminal
// event is eligible for durable handoff, and a failing handoff stays fail-soft.
{
	const runId = buildRunId(TEDI, "private-token-abc123@sample.test");
	const sensitiveError = new Error("provider-body-secret", {
		cause: new TypeError("login-token-secret"),
	});
	sensitiveError.name = "private-sender@sample.test";
	const logs: unknown[][] = [];
	const { log, warn, error } = console;
	console.log = console.warn = console.error = (...values) => logs.push(values);
	const dropped: TediRuntimeEvent[] = [];
	let nonterminalAttempts = 0;
	let attemptedTerminal: TediRuntimeEvent | undefined;
	try {
		const { platform, events } = ledger((event) => {
			if (event.kind === "message.received") {
				nonterminalAttempts++;
				throw new Error("nonterminal-raw-secret");
			}
			if (event.kind === "run.completed") {
				attemptedTerminal = event;
				throw sensitiveError;
			}
		});
		await mirrorTurnToLedger({
			...turn,
			platform,
			runId,
			userTurn: { ...turn.userTurn, content: "user-body-secret" },
			assistantTurn: { ...assistantTurn, content: "assistant-body-secret" },
			onTerminalDrop: (event) => {
				dropped.push(event);
				throw new Error("outbox-storage-secret");
			},
		});
		assert.ok(events.some(({ kind }) => kind === "message.completed"));
	} finally {
		Object.assign(console, { log, warn, error });
	}
	assert.equal(nonterminalAttempts, 1);
	assert.ok(attemptedTerminal);
	assert.deepEqual(dropped, [attemptedTerminal]);
	assert.equal(dropped[0]?.runId, runId);
	const logText = JSON.stringify(logs);
	assert.match(logText, /tedi\.ledger\.outbox_enqueue_failed/);
	assert.doesNotMatch(
		logText,
		/private-token-abc123|private-sender|body-secret|login-token-secret|outbox-storage-secret|nonterminal-raw-secret/,
	);
}

{
	const message = {
		id: "assistant:owned-run",
		tediId: TEDI,
		conversationId: turn.conversationId,
		role: "assistant",
		content: "Opaque answer or system notice",
		createdAt: "2026-06-13T19:18:59.000Z",
	} as const;
	const failed = ledgerMessageForRead({
		...message,
		runId: "owned-run",
		status: "failed",
		metadata: {
			error: "typed error",
			privateContext: "not for the transcript",
		},
	});
	assert.equal(failed.runId, "owned-run");
	assert.equal(failed.status, "failed");
	assert.equal(failed.error, "typed error");
	assert.ok(!Object.hasOwn(failed, "metadata"));
	const malformedError = ledgerMessageForRead({
		...message,
		status: "completed",
		metadata: { error: { private: "not a scalar error" } },
	});
	assert.ok(!Object.hasOwn(malformedError, "error"));
	assert.ok(!Object.hasOwn(malformedError, "runId"));
}
