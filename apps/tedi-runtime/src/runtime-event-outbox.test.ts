import assert from "node:assert/strict";
import type { TediRuntimeEvent } from "@tedix/api-contract/schemas/cognitive-runtime";
import {
	RuntimeEventOutbox,
	type RuntimeEventOutboxDeps,
	type RuntimeEventSink,
} from "./runtime-event-outbox";
import {
	LEDGER_OUTBOX_EXHAUSTED_REDRIVE_SECONDS,
	LEDGER_OUTBOX_PREFIX,
	LEDGER_OUTBOX_REDRIVE_SECONDS,
	type LedgerOutboxEntry,
	OBSERVATIONAL_MAX_REDRIVES,
	OBSERVATIONAL_PENDING_CAP,
} from "./runtime-event-outbox-queue";
import { K2PublishError } from "./k2-derived-events";
import type { HttpPlatformClient } from "./brain/platform-client";
import { mirrorFailedTurnToLedger, mirrorTurnToLedger } from "./ledger-mirror";

/** Minimal Map-backed stand-in for the DO storage surface the outbox touches. */
class FakeStorage {
	readonly rows = new Map<string, unknown>();
	async put<T>(
		key: string,
		value: T,
		_options?: DurableObjectPutOptions,
	): Promise<void> {
		this.rows.set(key, value);
	}
	async get<T>(key: string): Promise<T | undefined> {
		return this.rows.get(key) as T | undefined;
	}
	async delete(key: string): Promise<boolean> {
		return this.rows.delete(key);
	}
	async list<T>(opts: {
		prefix: string;
		limit?: number;
		startAfter?: string;
		noCache?: boolean;
	}): Promise<Map<string, T>> {
		const out = new Map<string, T>();
		for (const key of [...this.rows.keys()].sort()) {
			if (key.startsWith(opts.prefix) && key > (opts.startAfter ?? "")) {
				out.set(key, this.rows.get(key) as T);
				if (out.size === opts.limit) break;
			}
		}
		return out;
	}
}

function event(
	runId: string,
	id: string,
	kind: TediRuntimeEvent["kind"] = "tool.completed",
): TediRuntimeEvent {
	return {
		id: `${runId}:${id}`,
		tediId: "tedi-1",
		kind,
		conversationId: "tedi-1:agent:main:main",
		runId,
		sequence: 1,
		payload: {},
		runtime: { backend: "cloudflare-agents" },
		createdAt: "2026-09-13T00:00:00.000Z",
	} as TediRuntimeEvent;
}

function harness(
	sink: RuntimeEventSink | null = null,
	opts: Pick<RuntimeEventOutboxDeps, "derivedEvents" | "onTerminal"> & {
		fail?: boolean;
		storage?: FakeStorage;
		scheduleRedrive?: () => Promise<void>;
	} = {},
) {
	const storage = opts.storage ?? new FakeStorage();
	const pending: Promise<unknown>[] = [];
	const recorded: TediRuntimeEvent[] = [];
	let redrives = 0;
	const platform: RuntimeEventSink =
		sink ??
		(opts.fail
			? {
					async recordRuntimeEvent() {
						throw new Error("ledger unreachable");
					},
				}
			: {
					async recordRuntimeEvent(e) {
						recorded.push(e);
						return null;
					},
				});
	const outbox = new RuntimeEventOutbox({
		storage: storage as unknown as DurableObjectStorage,
		waitUntil: (promise) => {
			pending.push(promise);
		},
		platform: async () => platform,
		derivedEvents: opts.derivedEvents,
		onTerminal: opts.onTerminal,
		scheduleRedrive: async () => {
			redrives++;
			await opts.scheduleRedrive?.();
		},
	});
	return {
		outbox,
		storage,
		recorded,
		get redrives() {
			return redrives;
		},
		async settle() {
			while (pending.length > 0) await Promise.allSettled(pending.splice(0));
		},
	};
}

// Publishing returns before the remote write, but the full event is durable.
{
	const gate = Promise.withResolvers<void>();
	const recorded: TediRuntimeEvent[] = [];
	const h = harness({
		async recordRuntimeEvent(e) {
			await gate.promise;
			recorded.push(e);
		},
	});
	const observation = event("run-a", "tool");
	await h.outbox.publish(observation);
	const rows = await h.storage.list<LedgerOutboxEntry>({
		prefix: LEDGER_OUTBOX_PREFIX,
	});
	assert.deepEqual(
		[...rows.values()].map((row) => row.event),
		[observation],
	);
	const snapshot = await h.outbox.inspectRun("run-a");
	assert.equal(snapshot.inFlight, 1);
	assert.equal(snapshot.observational, 1);

	// Flush joins the in-flight write rather than resending it.
	const flushed = h.outbox.flush("run-a");
	gate.resolve();
	assert.equal(await flushed, true);
	assert.deepEqual(recorded, [observation]);
	assert.equal(h.storage.rows.size, 0);
}

// Flush recovers only this run's observations, leaving terminal retry to redrive.
{
	let fail = true;
	const delivered: TediRuntimeEvent[] = [];
	const h = harness({
		async recordRuntimeEvent(e) {
			if (fail) throw new Error("ledger unreachable");
			delivered.push(e);
		},
	});
	const observation = {
		...event("run-flush", "tool"),
		id: "opaque-provider-id",
	};
	const terminal = event("run-flush", "end", "run.completed");
	const lines: string[] = [];
	const realLog = console.log;
	console.log = (line: unknown) => lines.push(String(line));
	try {
		await h.outbox.publish(observation);
		await h.outbox.publish(event("other-run", "tool"));
		await h.settle();
		assert.equal(await h.outbox.flush("run-flush"), false);
		await h.outbox.enqueueTerminal(terminal);
		fail = false;
		assert.equal(await h.outbox.flush("run-flush"), true);
	} finally {
		console.log = realLog;
	}
	assert.deepEqual(delivered, [observation]);
	const recovered = lines
		.map((line) => JSON.parse(line))
		.find((line) => line._tr === "ledger_outbox_redriven");
	assert.equal(recovered?.via, "flush");
	assert.equal(recovered?.runId, "run-flush");
}

// Outbox diagnostics retain the exception cause and correlation without
// writing the event ID or an untrusted error message into Worker logs.
{
	const secret = "private-token-from-event-or-error";
	const failure = new Error(secret, { cause: new TypeError(secret) });
	const h = harness({
		async recordRuntimeEvent() {
			throw failure;
		},
	});
	const lines: string[] = [];
	const realWarn = console.warn;
	const realError = console.error;
	console.warn = (line: unknown) => lines.push(String(line));
	console.error = (line: unknown) => lines.push(String(line));
	try {
		await h.outbox.publish(event("opaque-run", secret));
		await h.settle();
		for (let i = 0; i < OBSERVATIONAL_MAX_REDRIVES; i++)
			await h.outbox.redrive();
	} finally {
		console.warn = realWarn;
		console.error = realError;
	}
	assert.ok(!lines.some((line) => line.includes(secret)));
	const diagnostics = lines.map((line) => JSON.parse(line));
	const background = diagnostics.find(
		(line) => line._tr === "ledger_outbox_background_publish_failed",
	);
	assert.equal(background?.runId, "opaque-run");
	assert.equal(background?.kind, "tool.completed");
	assert.equal(background?.exception.type, "Error");
	assert.equal(background?.exception.cause?.type, "TypeError");
	assert.ok(
		diagnostics.some((line) => line._tr === "ledger_observational_exhausted"),
	);
	assert.equal(h.storage.rows.size, 1, "diagnostics do not discard evidence");
}

// Report both lanes' storage failures without logging raw messages. An
// isolate reset is logged apart from a genuine storage failure.
{
	const secret = "private-token-from-storage";
	const failure = new Error(secret, {
		cause: new TypeError(
			`Durable Object reset because its code was updated. ${secret}`,
		),
	});
	const terminalFailure = new Error(`SQLITE_BUSY ${secret}`);
	const h = harness(null);
	const put = h.storage.put.bind(h.storage);
	h.storage.put = async <T>(
		key: string,
		value: T,
		options?: DurableObjectPutOptions,
	) => {
		if (key.startsWith(LEDGER_OUTBOX_PREFIX)) {
			assert.deepEqual(options, { noCache: true });
			throw key.endsWith(":terminal") ? terminalFailure : failure;
		}
		await put(key, value, options);
	};
	const lines: string[] = [];
	const realWarn = console.warn;
	console.warn = (line: unknown) => lines.push(String(line));
	try {
		await h.outbox.publish(event("storage-run", secret));
		await h.settle();
		assert.equal(h.recorded.length, 1, "background delivery proceeds");
		await assert.rejects(
			h.outbox.enqueueTerminal(event("storage-run", "terminal", "run.failed")),
			(error) => error === terminalFailure,
		);
		assert.equal(h.redrives, 0, "a failed terminal put does not arm redrive");
	} finally {
		console.warn = realWarn;
	}
	assert.ok(!lines.some((line) => line.includes(secret)));
	const failures = lines
		.map((line) => JSON.parse(line))
		.filter((line) => line._tr.startsWith("ledger_outbox_persist_"));
	assert.deepEqual(
		failures.map((line) => [line._tr, line.kind, line.delivery]),
		[
			[
				"ledger_outbox_persist_interrupted",
				"tool.completed",
				"background_without_durability",
			],
			["ledger_outbox_persist_failed", "run.failed", "not_queued"],
		],
	);
	assert.ok(failures.every((log) => log.runId === "storage-run"));
	assert.equal(failures[0].exception.cause?.type, "TypeError");
	assert.deepEqual(failures[0].messageClass, [
		"reset because its code was updated",
	]);
	assert.deepEqual(failures[1].messageClass, ["SQLITE_BUSY"]);
}

// Terminals must keep retrying past the observational alert threshold.
{
	const h = harness(null, { fail: true });
	await h.storage.put<LedgerOutboxEntry>(`${LEDGER_OUTBOX_PREFIX}run-d:3`, {
		event: event("run-d", "3", "run.completed"),
		class: "terminal",
		redrives: OBSERVATIONAL_MAX_REDRIVES,
		firstDroppedAt: 0,
	} satisfies LedgerOutboxEntry);
	assert.notEqual(
		await h.outbox.redrive(),
		null,
		"entries remain → reschedule",
	);
	const row = (await h.storage.get(
		`${LEDGER_OUTBOX_PREFIX}run-d:3`,
	)) as LedgerOutboxEntry;
	assert.equal(row.redrives, OBSERVATIONAL_MAX_REDRIVES + 1);
}

// A paused tedi's refused events must not wake it every five minutes forever.
{
	const h = harness(null, { fail: true });
	await h.storage.put<LedgerOutboxEntry>(`${LEDGER_OUTBOX_PREFIX}run-e:1`, {
		event: event("run-e", "1", "tool.completed"),
		class: "observational",
		redrives: OBSERVATIONAL_MAX_REDRIVES - 2,
		firstDroppedAt: 0,
	} satisfies LedgerOutboxEntry);
	assert.equal(await h.outbox.redrive(), LEDGER_OUTBOX_REDRIVE_SECONDS);
	assert.equal(
		await h.outbox.redrive(),
		LEDGER_OUTBOX_EXHAUSTED_REDRIVE_SECONDS,
		"only used-up rows remain → sweep rarely",
	);
	assert.equal(
		await h.outbox.redrive(),
		LEDGER_OUTBOX_EXHAUSTED_REDRIVE_SECONDS,
	);
}

// Cold redrive keeps the terminal behind failing evidence even after retry
// exhaustion. Unrelated runs continue independently.
{
	let failing = true;
	let observationAttempts = 0;
	const recorded: TediRuntimeEvent[] = [];
	const sink = {
		async recordRuntimeEvent(e: TediRuntimeEvent) {
			if (failing && e.kind === "tool.completed") {
				observationAttempts++;
				throw new Error("tool unavailable");
			}
			recorded.push(e);
			return null;
		},
	};
	const h = harness(sink);
	const observation = event("ordered", "z-tool");
	observation.payload = { result: "keep the original evidence" };
	const terminal = event("ordered", "a-terminal", "run.completed");
	await h.outbox.publish(observation);
	await h.settle();
	assert.ok(h.redrives > 0, "a background failure arms redrive");
	await h.outbox.orderedSink(sink).recordRuntimeEvent(terminal);
	assert.equal(observationAttempts, 1, "terminal does not retry a failed row");
	await h.outbox.publishTerminal(
		event("unrelated", "terminal", "run.completed"),
	);
	assert.deepEqual(
		recorded.map((e) => e.runId),
		["unrelated"],
	);
	const cold = harness(sink, { storage: h.storage }).outbox;
	for (let i = 0; i <= OBSERVATIONAL_MAX_REDRIVES; i++)
		assert.notEqual(await cold.redrive(), null);
	assert.equal(recorded.length, 1);
	failing = false;
	assert.equal(await cold.redrive(), null);
	assert.deepEqual(recorded.slice(1), [observation, terminal]);
	assert.equal(h.storage.rows.size, 0);
}

// A large backlog is read in bounded, uncached pages, with terminals still
// fenced behind observations on later pages and stored under opaque event IDs.
{
	const h = harness(null);
	const list = h.storage.list.bind(h.storage);
	h.storage.list = async (opts) => {
		assert.ok(opts.limit && opts.limit <= 8);
		assert.equal(opts.noCache, true);
		return list(opts);
	};
	await h.storage.put(`${LEDGER_OUTBOX_PREFIX}a-terminal`, {
		event: event("commitments", "terminal", "run.completed"),
		class: "terminal",
		redrives: 0,
		firstDroppedAt: Date.now(),
	} satisfies LedgerOutboxEntry);
	for (let index = 0; index < 18; index++) {
		await h.storage.put(`${LEDGER_OUTBOX_PREFIX}z-event-${index}`, {
			event: event(index === 9 ? "commitments" : "another-run", String(index)),
			redrives: 0,
			firstDroppedAt: Date.now(),
			class: "observational",
		} satisfies LedgerOutboxEntry);
	}
	assert.equal(await h.outbox.redrive(), null);
	assert.deepEqual(
		h.recorded.filter((e) => e.runId === "commitments").map((e) => e.kind),
		["tool.completed", "run.completed"],
	);
	assert.equal(h.storage.rows.size, 0);
}

// A terminal called while an observational put is pending still goes second.
{
	const gate = Promise.withResolvers<void>();
	const putStarted = Promise.withResolvers<void>();
	const h = harness(null);
	const put = h.storage.put.bind(h.storage);
	h.storage.put = async (key, value) => {
		if (key.includes("tool")) {
			putStarted.resolve();
			await gate.promise;
		}
		await put(key, value);
	};
	const publication = h.outbox.publish(event("race", "tool"));
	await putStarted.promise;
	const terminal = h.outbox.publishTerminal(
		event("race", "terminal", "run.completed"),
	);
	gate.resolve();
	await Promise.all([publication, terminal]);
	assert.deepEqual(
		h.recorded.map((e) => e.kind),
		["tool.completed", "run.completed"],
	);
	assert.equal(h.storage.rows.size, 0);
}

// A broken scheduler cannot strand an immediately deliverable terminal or
// prevent the owner from releasing per-run state.
{
	const finished: string[] = [];
	const h = harness(null, {
		onTerminal: async (runId) => void finished.push(runId),
		scheduleRedrive: async () => {
			throw new Error("scheduler unavailable");
		},
	});
	const terminal = event("scheduler", "3", "run.completed");
	await h.outbox.publishTerminal(terminal);
	assert.deepEqual(h.recorded, [terminal]);
	assert.deepEqual(finished, ["scheduler"]);
}

async function seedBacklog(storage: FakeStorage, count: number) {
	for (let i = 0; i < count; i++)
		await storage.put<LedgerOutboxEntry>(`${LEDGER_OUTBOX_PREFIX}seed:${i}`, {
			event: event("seed", String(i)),
			redrives: 0,
			firstDroppedAt: 0,
			class: "observational",
		});
}

// Cap reservation is global across runs. An unresolved background-only send has
// its durable barrier before eviction, and only its own confirmed success clears it.
{
	const gate = Promise.withResolvers<void>();
	const h = harness({
		async recordRuntimeEvent() {
			await gate.promise;
		},
	});
	await seedBacklog(h.storage, OBSERVATIONAL_PENDING_CAP - 1);
	await Promise.all([
		h.outbox.publish(event("first", "tool")),
		h.outbox.publish(event("second", "tool")),
	]);
	assert.equal(
		(await h.storage.list({ prefix: LEDGER_OUTBOX_PREFIX })).size,
		OBSERVATIONAL_PENDING_CAP,
	);
	const cold = harness(null, { storage: h.storage });
	assert.equal((await cold.outbox.inspectRun("second")).blockedPending, 1);
	assert.equal(
		await cold.outbox.flush("second"),
		false,
		"cold barrier sees unresolved non-durable send",
	);
	await cold.outbox.publishTerminal(
		event("second", "terminal", "run.completed"),
	);
	assert.deepEqual(cold.recorded, []);
	gate.resolve();
	await h.settle();
	assert.equal(
		await cold.outbox.flush("second"),
		true,
		"only confirmed delivery clears the marker",
	);
}

// A failed hydration cannot admit payloads against an unknown queue size.
// The next publish can persist once storage reads recover.
{
	const h = harness(null, { fail: true });
	const list = h.storage.list.bind(h.storage);
	let unavailable = true;
	h.storage.list = async (opts) => {
		if (unavailable) throw Error("storage temporarily unavailable");
		return list(opts);
	};
	await h.outbox.publish(event("hydrate", "one"));
	await h.settle();
	unavailable = false;
	const recovered = event("hydrate", "two");
	await h.outbox.publish(recovered);
	await h.settle();
	const cold = harness(null, { storage: h.storage });
	await cold.outbox.redrive();
	assert.deepEqual(cold.recorded, [recovered]);
}

// Operator diagnostics read one exact run without publishing or exposing payloads.
{
	const h = harness(null, { fail: true });
	const observation = event("inspect", "tool");
	observation.payload = { result: "private-observation-payload" };
	await h.outbox.publish(observation);
	await h.outbox.publish(event("inspect-other", "tool"));
	await h.settle();
	await h.outbox.publishTerminal(event("inspect", "3", "run.completed"));
	const snapshot = await h.outbox.inspectRun("inspect");
	assert.equal(snapshot.observational, 1);
	assert.equal(snapshot.terminal, 1);
	assert.deepEqual(snapshot.kinds, {
		"tool.completed": 1,
		"run.completed": 1,
	});
	assert.ok(snapshot.oldestPendingAgeMs !== null);
	assert.doesNotMatch(
		JSON.stringify(snapshot),
		/inspect-other|private-observation-payload/,
	);
	assert.equal(h.storage.rows.size, 3, "inspection does not mutate the queue");
}

// K2 fan-out starts only after the canonical API/D1 write resolves. It is a
// derivative lane: failure is reported but cannot retain or block ledger rows.
{
	const canonicalGate = Promise.withResolvers<void>();
	const order: string[] = [];
	const h = harness(
		{
			async recordRuntimeEvent() {
				await canonicalGate.promise;
				order.push("canonical");
			},
		},
		{
			derivedEvents: {
				async publish() {
					order.push("derived");
					throw new K2PublishError("K2 unavailable", true, 3);
				},
			},
		},
	);
	const observation = event("derived-failure", "tool");
	const warnings: string[] = [];
	const realWarn = console.warn;
	console.warn = (line: unknown) => warnings.push(String(line));
	try {
		await h.outbox.publish(observation);
		canonicalGate.resolve();
		await h.settle();
		assert.deepEqual(order, ["canonical", "derived"]);
		assert.equal(h.storage.rows.size, 0, "K2 never gates canonical cleanup");
		const failure = warnings
			.map((line) => JSON.parse(line))
			.find((line) => line._tr === "k2_derived_event_publish_failed");
		assert.equal(failure?.eventId, observation.id);
		assert.equal(failure.k2Error, "K2 unavailable");
		assert.equal(failure.retryable, true);
		assert.equal(failure.attempts, 3);
	} finally {
		console.warn = realWarn;
	}
}

// The actual mirror must retain a selectively failing assistant row across eviction.
for (const failed of [false, true]) {
	let unavailable = true;
	const accepted: TediRuntimeEvent[] = [];
	const sink = {
		async recordRuntimeEvent(e: TediRuntimeEvent) {
			if (unavailable && e.kind === "message.completed")
				throw new Error("assistant row unavailable");
			accepted.push(e);
		},
	};
	const h = harness(sink);
	const runId = `reply-${failed}`;
	const opts = {
		platform: h.outbox.orderedSink(sink) as HttpPlatformClient,
		tediId: "tedi-1",
		conversationId: "tedi-1:workflow:judge",
		runId,
		userTurn: { content: "question", ts: 1000 },
		assistantTurn: { content: '{"answer":"original complete text"}', ts: 2000 },
	};
	if (failed)
		await mirrorFailedTurnToLedger({ ...opts, error: "permission denied" });
	else await mirrorTurnToLedger(opts);
	await h.settle();
	assert.deepEqual(
		accepted.map((e) => e.kind),
		["message.received", "run.started"],
	);
	assert.equal(
		h.storage.rows.size,
		2,
		"assistant and terminal are both durable",
	);
	const cold = harness(sink, { storage: h.storage }).outbox;
	assert.notEqual(await cold.redrive(), null);
	assert.equal(accepted.length, 2, "terminal cannot overtake the absent reply");
	unavailable = false;
	await cold.redrive();
	await cold.redrive();
	assert.deepEqual(
		accepted.map((e) => e.kind),
		[
			"message.received",
			"run.started",
			"message.completed",
			failed ? "run.failed" : "run.completed",
		],
	);
	const reply = accepted[2]!;
	assert.equal(reply.runId, runId);
	assert.equal(reply.conversationId, opts.conversationId);
	assert.equal(reply.payload?.content, opts.assistantTurn.content);
	if (failed) {
		assert.equal(reply.payload?.status, "failed");
		assert.equal(reply.payload?.error, "permission denied");
	}
	assert.equal(h.storage.rows.size, 0);
}

// A stuck step row delays the run's end, across a restart, but not its answer.
{
	let stuck = true;
	const accepted: string[] = [];
	const sink = {
		async recordRuntimeEvent(e: TediRuntimeEvent) {
			if (stuck && e.kind === "step.completed") throw new Error("unavailable");
			accepted.push(e.kind);
		},
	};
	const runId = "answer-first";
	const h = harness(sink);
	await h.outbox.publish(event(runId, "step", "step.completed"));
	await mirrorTurnToLedger({
		platform: h.outbox.orderedSink(sink) as HttpPlatformClient,
		tediId: "tedi-1",
		conversationId: "tedi-1:workflow:judge",
		runId,
		userTurn: { content: "question", ts: 1000 },
		assistantTurn: { content: "answer", ts: 2000 },
		drainObservations: () => h.outbox.flush(runId),
	});
	await h.settle();
	const beforeEnd = ["message.completed", "message.received", "run.started"];
	assert.deepEqual(accepted, beforeEnd);
	stuck = false;
	const cold = harness(sink, { storage: h.storage }).outbox;
	await cold.redrive();
	await cold.redrive();
	assert.deepEqual(accepted, [...beforeEnd, "step.completed", "run.completed"]);
	assert.equal(h.storage.rows.size, 0);
}

// Saturation retains the answer and durably fences a run that lost evidence.
{
	const h = harness(null, { fail: true });
	await seedBacklog(h.storage, OBSERVATIONAL_PENDING_CAP);
	await h.outbox.publish(event("overflow", "lost"));
	const reply = event("reply-at-cap", "2", "message.completed");
	reply.payload = { role: "assistant", content: "retained answer" };
	const sink: RuntimeEventSink = { recordRuntimeEvent: async () => {} };
	await h.outbox.orderedSink(sink).recordRuntimeEvent(reply);
	await h.settle();
	const rows = await h.storage.list<LedgerOutboxEntry>({
		prefix: LEDGER_OUTBOX_PREFIX,
	});
	assert.equal(rows.size, OBSERVATIONAL_PENDING_CAP + 1);
	assert.deepEqual(
		[...rows.values()].find((row) => row.event.id === reply.id)?.event,
		reply,
	);
	const cold = harness(null, { storage: h.storage });
	await cold.outbox.publishTerminal(
		event("overflow", "terminal", "run.completed"),
	);
	assert.deepEqual(cold.recorded, []);
	assert.equal(await cold.outbox.flush("overflow"), false);
}

// An unconfirmed reply fences the terminal after restart, even if the
// terminal write is the first chance to persist the blocker.
for (const loseMarker of [false, true]) {
	let storageUnavailable = loseMarker;
	const h = harness(null, { fail: true });
	const put = h.storage.put.bind(h.storage);
	h.storage.put = async (key, value) => {
		if (storageUnavailable || key.endsWith(":2"))
			throw new Error("reply storage unavailable");
		await put(key, value);
	};
	const platform: RuntimeEventSink = { recordRuntimeEvent: async () => {} };
	const sink = h.outbox.orderedSink(platform);
	await sink.recordRuntimeEvent(event("lost-marker", "2", "message.completed"));
	await h.settle();
	storageUnavailable = false;
	await sink.recordRuntimeEvent(event("lost-marker", "3", "run.completed"));
	const cold = harness(null, { storage: h.storage });
	assert.notEqual(await cold.outbox.redrive(), null);
	assert.deepEqual(cold.recorded, []);
	assert.equal((await cold.outbox.inspectRun("lost-marker")).blockedPending, 1);
}

// A late success for another non-durable send cannot clear an unknown lost reply.
{
	let storageUnavailable = true;
	const delayed = Promise.withResolvers<void>();
	const terminalStored = Promise.withResolvers<void>();
	const terminalEvent = event("late-send", "3", "run.completed");
	const delivered: TediRuntimeEvent[] = [];
	const sink: RuntimeEventSink = {
		async recordRuntimeEvent(e) {
			if (e.kind === "message.completed") throw new Error("reply unavailable");
			if (e.kind === "tool.completed") await delayed.promise;
			delivered.push(e);
		},
	};
	const h = harness(sink);
	const put = h.storage.put.bind(h.storage);
	h.storage.put = async (key, value) => {
		if (storageUnavailable) throw new Error("storage unavailable");
		await put(key, value);
		if (key === `${LEDGER_OUTBOX_PREFIX}${terminalEvent.id}`) {
			terminalStored.resolve();
		}
	};
	await h.outbox.publish(event("late-send", "tool"));
	await h.outbox
		.orderedSink(sink)
		.recordRuntimeEvent(event("late-send", "2", "message.completed"));
	storageUnavailable = false;
	// Terminal persistence restores the unknown blocker before flush waits for
	// the old tool send, which can now decrement the ordinary pending counter.
	const terminal = h.outbox.publishTerminal(terminalEvent);
	assert.equal(
		await Promise.race([
			terminalStored.promise.then(() => true),
			terminal.then(() => false),
		]),
		true,
	);
	delayed.resolve();
	await terminal;
	await h.settle();
	const cold = harness(sink, { storage: h.storage }).outbox;
	assert.notEqual(await cold.redrive(), null);
	assert.deepEqual(
		delivered.map((e) => e.kind),
		["tool.completed"],
	);
	assert.equal((await cold.inspectRun("late-send")).blockedPending, 1);
}

// A cached reply can outlive an API outage. Restore its original observations
// before its terminal, without publishing another run or manufacturing an event.
{
	const h = harness(null);
	const original = [
		event("replayed", "terminal", "run.failed"),
		...[0, 1, 2, 3].map((i) =>
			event("replayed", `step-${i}`, "step.completed"),
		),
		event("replayed", "reply", "message.completed"),
	];
	for (const row of [
		...original,
		event("other-run", "reply", "message.completed"),
	])
		await h.storage.put<LedgerOutboxEntry>(`${LEDGER_OUTBOX_PREFIX}${row.id}`, {
			event: row,
			class: row.kind === "run.failed" ? "terminal" : "observational",
			redrives: 1,
			firstDroppedAt: 1,
		});
	assert.equal(await h.outbox.redriveRun(""), false);
	assert.deepEqual(h.recorded, []);
	assert.equal(await h.outbox.redriveRun("replayed"), false);
	assert.deepEqual(h.recorded.at(-1), original[0]);
	assert.deepEqual(
		new Set(h.recorded.slice(0, -1)),
		new Set(original.slice(1)),
	);
	assert.equal((await h.outbox.inspectRun("other-run")).observational, 1);
	await h.outbox.redriveRun("replayed");
	assert.equal(
		h.recorded.length,
		original.length,
		"replaying an acknowledged run adds no events",
	);
}
// A targeted replay and scheduled retry cannot overwrite each other's failure.
{
	const h = harness(null, { fail: true });
	const row = event("still-unavailable", "terminal", "run.failed");
	await h.storage.put<LedgerOutboxEntry>(`${LEDGER_OUTBOX_PREFIX}${row.id}`, {
		event: row,
		class: "terminal",
		redrives: 0,
		firstDroppedAt: 1,
	});
	await Promise.all([
		h.outbox.redriveRun("still-unavailable"),
		h.outbox.redrive(),
	]);
	const snapshot = await h.outbox.inspectRun("still-unavailable");
	assert.equal(snapshot.terminal, 1);
	assert.equal(snapshot.maxRedrives, 2);
}

// Cold startup schedules outstanding work without sending it inline.
{
	const h = harness(null);
	await h.outbox.ensureRedrive();
	assert.equal(h.redrives, 0, "an empty runtime must not create an idle wake");
	const row = event("persisted", "terminal", "run.failed");
	await h.storage.put<LedgerOutboxEntry>(`${LEDGER_OUTBOX_PREFIX}${row.id}`, {
		event: row,
		class: "terminal",
		redrives: 1,
		firstDroppedAt: 1,
	});
	await h.outbox.ensureRedrive();
	assert.equal(h.redrives, 1);
	assert.equal(
		h.recorded.length,
		0,
		"startup only arms existing evidence delivery",
	);
	await h.outbox.redrive();
	assert.deepEqual(h.recorded, [row]);
	await h.outbox.ensureRedrive();
	assert.equal(h.redrives, 1, "a drained runtime must return to silence");
}

// A reset between a durable tool.started and its completion discards the
// isolate. The next one closes the call before the run's terminal is visible.
{
	const dying = harness({
		recordRuntimeEvent: () => new Promise(() => {}),
	});
	await dying.outbox.publish(event("reset", "tool.0.started", "tool.started"));
	await dying.outbox.publish(event("reset", "tool.1.started", "tool.started"));
	const completed = event("reset", "tool.1.completed");
	await dying.outbox.publish(completed);
	const { outbox, recorded } = harness(null, { storage: dying.storage });
	assert.equal(await outbox.flush("reset"), true);
	await outbox.publishTerminal(event("reset", "3", "run.completed"));
	const interrupted = recorded.find((e) => e.id === "reset:tool.0.failed");
	assert.equal(interrupted?.kind, "tool.failed");
	assert.equal(
		(interrupted?.payload as { interrupted?: boolean }).interrupted,
		true,
	);
	assert.equal(
		recorded.some((e) => e.id === "reset:tool.1.failed"),
		false,
		"a durable completion is delivered instead of an interruption",
	);
	assert.ok(recorded.some((e) => e.id === completed.id));
	assert.equal(recorded.at(-1)?.kind, "run.completed");
}
