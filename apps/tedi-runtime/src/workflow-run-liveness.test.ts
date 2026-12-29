import "../test/mocked-core-store";
import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import type { TediRuntimeEvent } from "@tedix/api-contract/schemas/cognitive-runtime";
import {
	HttpPlatformClient,
	type PlatformClient,
} from "./brain/platform-client";
import type { FacetWorkflowTurnInput } from "./chat-turn-input";
import { memoryStorage, tediDo } from "../test/tedi-do";
import {
	workflowRunIsTerminal,
	withWorkflowTurnLiveness,
} from "./workflow-run-liveness";

const workflowInstanceId = "workflow-1";
const input = {
	runId: "run-1",
	sessionKey: "delegated:home-1",
	conversationId: "cto:delegated:home-1",
	userText: "Inspect the failure",
	userTs: Date.parse("2026-10-28T17:06:59.000Z"),
} satisfies FacetWorkflowTurnInput;
const turnInput = { ...input, workflowInstanceId };
const contextKey = `wfctx:${workflowInstanceId}`;

function workflowProbe(
	platform: Pick<PlatformClient, "listRuntimeEvents"> &
		Partial<Pick<PlatformClient, "recordRuntimeEvent">>,
	fields: Record<string, unknown>,
) {
	const storage = memoryStorage({
		[`runtime-admission-workflow:${input.runId}`]: {
			id: workflowInstanceId,
			params: input,
		},
	});
	const agent = tediDo({
		state: { tediId: "cto" },
		ctx: { storage },
		ensureIdentity: async () => {},
		assertChatTurnActive: async () => {},
		keepAliveWhile: (run: () => Promise<unknown>) => run(),
		sessionRepo: { findTurnByIdempotencyKey: () => null },
		getPlatformClient: async () => platform,
		...fields,
	});
	return { agent, storage };
}

{
	const terminal: TediRuntimeEvent = {
		id: "terminal-1",
		tediId: "cto",
		runId: input.runId,
		kind: "run.completed",
		createdAt: "2026-10-28T16:06:59.000Z",
	};
	// The terminal predates arrival (clock skew) and is buried under a full
	// page of newer retries. A client-side filter cannot find it.
	const ledger: TediRuntimeEvent[] = Array.from({ length: 600 }, (_, i) => ({
		...terminal,
		id: `retry-${i}`,
		kind: "step.retry",
		createdAt: "2026-10-28T18:00:00.000Z",
	}));
	const client = new HttpPlatformClient({
		apiBaseUrl: "https://api.example.test",
		apiAuthMode: "service-binding",
		tediId: "cto",
		fetch: async (_url, init) => {
			const { runId, tediId, kind, since, limit } = JSON.parse(
				String(init?.body),
			).json;
			const events = ledger
				.filter(
					(event) =>
						event.runId === runId &&
						event.tediId === tediId &&
						(!kind || event.kind === kind) &&
						(!since || event.createdAt >= since),
				)
				.slice(0, limit);
			return Response.json({ json: { events } });
		},
	});
	assert.equal(
		await workflowRunIsTerminal(client, input.runId, input.userTs),
		false,
	);
	ledger.push(terminal);
	const { agent, storage } = workflowProbe(client, {
		liveWorkItemSlots: new Map(),
		cleanupChatWorkflowImages: async () => {},
		ensureModelPolicy: async () => {},
		logDanglingTurnIfAny: () => {},
		sessionHarness: { appendTurn: async () => {} },
		prepareMcpFacetTurn: async () => ({
			tools: {},
			system: "",
			turnBinding: null,
		}),
		runConversationFacetTurn: () => assert.fail("terminal run reached model"),
		restartWorkflow: () => assert.fail("terminal run restarted"),
		recordWorkflowRetryOwnership: () => assert.fail("terminal run wrote retry"),
		settleWorkflowFailure: () => assert.fail("existing outcome overwritten"),
		settleWorkflowSuccess: () => assert.fail("existing outcome overwritten"),
	});
	const runFacetTurn = () => agent.runFacetWorkflowTurn(turnInput);
	for (const kind of ["run.completed", "run.failed"] as const) {
		terminal.kind = kind;
		assert.equal((await runFacetTurn()).stopReason, "run_terminal", kind);
	}
	terminal.kind = "run.canceled";
	const result = await runFacetTurn();
	assert.equal(result.stopReason, "run_terminal", terminal.kind);

	const workflowName = "CHAT_TURN_WORKFLOW";
	const poll = { workflowInstanceId, attempt: 0 };
	const transientError = "Durable Object reset because its code was updated.";
	const slotKey = `fanoutslot:${input.runId}`;
	for (const [path, handle] of [
		[
			"completion",
			() => agent.onWorkflowComplete(workflowName, workflowInstanceId, result),
		],
		[
			"error",
			() =>
				agent.onWorkflowError(workflowName, workflowInstanceId, transientError),
		],
		[
			"redrive",
			() =>
				agent.redriveTransientWorkflow(contextKey, input, poll, transientError),
		],
		["start watchdog", () => agent.reconcileChatWorkflowStart(poll)],
	] as const) {
		await storage.put(contextKey, input);
		await storage.put(slotKey, workflowInstanceId);
		agent.liveWorkItemSlots.set(input.runId, workflowInstanceId);
		await handle();
		assert.equal(
			await storage.get(contextKey),
			undefined,
			`${path} leaves dispatch`,
		);
		assert.equal(
			await storage.get(slotKey),
			undefined,
			`${path} leaves fan-out slot`,
		);
	}
}

await assert.rejects(
	workflowRunIsTerminal(null, input.runId),
	/ledger unavailable/,
);
await assert.rejects(
	workflowRunIsTerminal(
		{ listRuntimeEvents: () => Promise.reject(new Error("read unavailable")) },
		input.runId,
	),
	/read unavailable/,
);

const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
const timers = new Map<number, { callback: () => void; delay: number }>();
let nextTimer = 0;
globalThis.setTimeout = ((callback: () => void, delay: number) => {
	timers.set(++nextTimer, { callback, delay });
	return nextTimer;
}) as typeof setTimeout;
globalThis.clearTimeout = ((id: number) => {
	timers.delete(id);
}) as typeof clearTimeout;

async function fireTimer(maxDelay: number) {
	assert.equal(timers.size, 1);
	const [id, { callback, delay }] = [...timers][0]!;
	assert.ok(
		delay > 0 && delay <= maxDelay,
		`unexpected timer delay: ${delay}ms`,
	);
	timers.delete(id);
	callback();
	await setImmediate();
}

try {
	const events: TediRuntimeEvent[] = [];
	const finish = Promise.withResolvers<void>();
	const { agent } = workflowProbe(
		{
			listRuntimeEvents: async () => ({ events: [] }),
			recordRuntimeEvent: async (event) => {
				events.push(event);
			},
		},
		{
			runFacetWorkflowTurnImpl: async () => {
				await finish.promise;
				return { text: "answer", stopReason: "stop", toolCalls: [] };
			},
		},
	);
	const turn = agent.runFacetWorkflowTurn(turnInput);
	await setImmediate();
	for (const count of [1, 2]) {
		await fireTimer(60_000);
		assert.equal(events.length, count);
		const { kind, runId, conversationId } = events[count - 1]!;
		assert.deepEqual(
			{ kind, runId, conversationId },
			{
				kind: "message.progress",
				runId: input.runId,
				conversationId: input.conversationId,
			},
		);
	}
	assert.notEqual(events[0]!.id, events[1]!.id);
	finish.resolve();
	assert.equal((await turn).text, "answer");
	assert.equal(timers.size, 0, "a successful turn stops heartbeating");

	const quietLedger = {
		recordRuntimeEvent: () => assert.fail("unexpected heartbeat"),
	};
	await assert.rejects(
		withWorkflowTurnLiveness(turnInput, quietLedger, "cto", async () => {
			throw new Error("model failed");
		}),
		/model failed/,
	);
	assert.equal(timers.size, 0, "a failed turn stops heartbeating");

	const hungWriteTurn = withWorkflowTurnLiveness(
		turnInput,
		{ recordRuntimeEvent: () => new Promise(() => {}) },
		"cto",
		async () => "answer",
	);
	await fireTimer(60_000);
	await fireTimer(1_000);
	assert.equal(await hungWriteTurn, "answer");

	await withWorkflowTurnLiveness(
		{ ...turnInput, sessionKey: "__test:quiet" },
		quietLedger,
		"cto",
		async () =>
			assert.equal(timers.size, 0, "ephemeral turns do not arm a timer"),
	);
} finally {
	globalThis.setTimeout = realSetTimeout;
	globalThis.clearTimeout = realClearTimeout;
}
