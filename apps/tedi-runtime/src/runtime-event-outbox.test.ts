import assert from "node:assert/strict";
import type { TediRuntimeEvent } from "@tedix/api-contract/schemas/cognitive-runtime";
import {
	RuntimeEventOutbox,
	type RuntimeEventSink,
} from "./runtime-event-outbox";
import {
	LEDGER_OUTBOX_PREFIX,
	type LedgerOutboxEntry,
	OBSERVATIONAL_MAX_REDRIVES,
	OBSERVATIONAL_PENDING_CAP,
} from "./runtime-event-outbox-queue";
import {
	type DerivedRuntimeEventSink,
	K2PublishError,
} from "./k2-derived-events";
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

interface Harness {
	outbox: RuntimeEventOutbox;
	storage: FakeStorage;
	pending: Promise<unknown>[];
	recorded: TediRuntimeEvent[];
	redrives: number;
	settle(): Promise<void>;
}

function harness(
	sink: RuntimeEventSink | null,
	opts?: { fail?: boolean; derivedEvents?: DerivedRuntimeEventSink },
) {
	const storage = new FakeStorage();
	const pending: Promise<unknown>[] = [];
	const recorded: TediRuntimeEvent[] = [];
	const state = { redrives: 0 };
	const platform: RuntimeEventSink | null =
		sink ??
		(opts?.fail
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
		derivedEvents: opts?.derivedEvents,
		scheduleRedrive: async () => {
			state.redrives++;
		},
	});
	return {
		outbox,
		storage,
		pending,
		recorded,
		get redrives() {
			return state.redrives;
		},
		async settle() {
			while (pending.length > 0) await Promise.allSettled(pending.splice(0));
		},
	} as Harness;
}

// 1. The hot path returns durable-but-unpublished: publish() resolves while the
//    remote write is still in flight. This is the whole point of the change — a
//    ~1s ledger RPC no longer sits between two model rounds.
{
	let release: () => void = () => {};
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const recorded: TediRuntimeEvent[] = [];
	const h = harness({
		async recordRuntimeEvent(e) {
			await gate;
			recorded.push(e);
			return null;
		},
	});
	await h.outbox.publish(event("run-a", "tool.0.started"));
	assert.equal(recorded.length, 0, "remote write must not block publish()");
	assert.equal(h.storage.rows.size, 1, "event is durable locally first");
	const entry = ([...h.storage.rows] as [string, LedgerOutboxEntry][])[0];
	assert.ok(entry, "exactly one outbox row");
	assert.ok(entry[0].startsWith(`${LEDGER_OUTBOX_PREFIX}run-a:`));
	assert.equal(entry[1].class, "observational");

	release();
	await h.settle();
	assert.equal(recorded.length, 1, "background publish lands");
	assert.equal(h.storage.rows.size, 0, "and clears its outbox row");
}

// 2. A failed background publish keeps the row and arms the sweep; the sweep
//    then succeeds and clears it.
{
	let fail = true;
	const recorded: TediRuntimeEvent[] = [];
	const h = harness({
		async recordRuntimeEvent(e) {
			if (fail) throw new Error("ledger unreachable");
			recorded.push(e);
			return null;
		},
	});
	await h.outbox.publish(event("run-b", "step:1:0", "step.completed"));
	await h.settle();
	assert.equal(h.storage.rows.size, 1, "failed publish survives locally");
	assert.ok(h.redrives >= 1, "and arms the redrive sweep");

	fail = false;
	assert.equal(await h.outbox.redrive(), false, "sweep drains the outbox");
	assert.equal(recorded.length, 1);
	assert.equal(h.storage.rows.size, 0);
}

// A run's flush that recovers a failed publish logs it, so every
// background failure in Worker logs can be matched to its delivery.
{
	let fail = true;
	const h = harness({
		async recordRuntimeEvent() {
			if (fail) throw new Error("ledger unreachable");
			return null;
		},
	});
	const lines: string[] = [];
	const realLog = console.log;
	const realWarn = console.warn;
	console.log = (line: unknown) => lines.push(String(line));
	console.warn = (line: unknown) => lines.push(String(line));
	try {
		await h.outbox.publish(event("run-flush", "step:1:0", "step.completed"));
		await h.settle();
		fail = false;
		assert.equal(await h.outbox.flush("run-flush"), true);
	} finally {
		console.log = realLog;
		console.warn = realWarn;
	}
	const recovered = lines
		.map((line) => JSON.parse(line))
		.find((line) => line._tr === "ledger_outbox_redriven");
	assert.equal(recovered?.via, "flush");
	assert.equal(recovered?.runId, "run-flush");
	assert.equal(h.storage.rows.size, 0);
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
	assert.ok(lines.length >= 2);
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

// 3. Observational entries give up after their (short) budget with the
//    `ledger_observational_lost` marker, never the terminal one.
{
	const h = harness(null, { fail: true });
	const key = `${LEDGER_OUTBOX_PREFIX}run-c:tool.0.completed`;
	await h.storage.put<LedgerOutboxEntry>(key, {
		event: event("run-c", "tool.0.completed"),
		redrives: OBSERVATIONAL_MAX_REDRIVES - 1,
		firstDroppedAt: 0,
		class: "observational",
	});
	const errors: string[] = [];
	const realError = console.error;
	console.error = (line: unknown) => errors.push(String(line));
	try {
		assert.equal(await h.outbox.redrive(), true);
	} finally {
		console.error = realError;
	}
	assert.equal(h.storage.rows.size, 1, "exhausted entry remains recoverable");
	assert.ok(
		errors.some((line) => line.includes("ledger_observational_exhausted")),
		"reports exhausted observations",
	);
}

// 4. Legacy rows carry no `class`. They must keep the long TERMINAL budget —
//    a run.completed that vanished at redrive 6 would orphan the run.
{
	const h = harness(null, { fail: true });
	await h.storage.put<LedgerOutboxEntry>(`${LEDGER_OUTBOX_PREFIX}run-d:3`, {
		event: event("run-d", "3", "run.completed"),
		redrives: OBSERVATIONAL_MAX_REDRIVES,
		firstDroppedAt: 0,
	} satisfies LedgerOutboxEntry);
	assert.equal(await h.outbox.redrive(), true, "entries remain → reschedule");
	const row = (await h.storage.get(
		`${LEDGER_OUTBOX_PREFIX}run-d:3`,
	)) as LedgerOutboxEntry;
	assert.equal(row.redrives, OBSERVATIONAL_MAX_REDRIVES + 1);
}

// 5. flush(runId) is the visibility barrier: it awaits this isolate's in-flight
//    publishes and retries only that run's rows. Another run's backlog must not
//    be dragged into a settle.
{
	let fail = true;
	const recorded: TediRuntimeEvent[] = [];
	const h = harness({
		async recordRuntimeEvent(e) {
			if (fail) throw new Error("ledger unreachable");
			recorded.push(e);
			return null;
		},
	});
	await h.outbox.publish(event("run-e", "tool.0.completed"));
	await h.outbox.publish(event("run-f", "tool.0.completed"));
	await h.settle();
	assert.equal(h.storage.rows.size, 2);

	fail = false;
	await h.outbox.flush("run-e");
	assert.deepEqual(
		recorded.map((e) => e.runId),
		["run-e"],
		"flush is scoped to the run being settled",
	);
	assert.equal(h.storage.rows.size, 1);
}

// 6. flush() must not burn the terminal lane's retry budget or block a settle
//    behind it.
{
	const h = harness(null, { fail: true });
	await h.storage.put<LedgerOutboxEntry>(`${LEDGER_OUTBOX_PREFIX}run-g:3`, {
		event: event("run-g", "3", "run.completed"),
		redrives: 0,
		firstDroppedAt: 0,
		class: "terminal",
	});
	await h.outbox.flush("run-g");
	const row = (await h.storage.get(
		`${LEDGER_OUTBOX_PREFIX}run-g:3`,
	)) as LedgerOutboxEntry;
	assert.equal(row.redrives, 0, "flush leaves the terminal lane alone");
}

// 7. Saturation: past the cap the isolate stops growing DO storage but still
//    attempts the write, so a long API outage degrades rather than wedges.
{
	const h = harness(null, { fail: true });
	for (let i = 0; i <= OBSERVATIONAL_PENDING_CAP; i++) {
		await h.outbox.publish(event("run-h", `tool.${i}.completed`));
	}
	await h.settle();
	assert.equal(
		[...h.storage.rows.keys()].filter((key) =>
			key.startsWith(LEDGER_OUTBOX_PREFIX),
		).length,
		OBSERVATIONAL_PENDING_CAP,
		"persisted rows are capped",
	);
}

// A terminal cannot overtake selectively failing tool evidence. Cold redrive does
// not rely on insertion/key order; unrelated runs continue independently.
{
	let failing = true;
	const recorded: TediRuntimeEvent[] = [];
	const sink = {
		async recordRuntimeEvent(e: TediRuntimeEvent) {
			if (failing && e.kind === "tool.completed")
				throw new Error("tool unavailable");
			recorded.push(e);
			return null;
		},
	};
	const h = harness(sink);
	await h.outbox.publish(event("ordered", "z-tool"));
	await h.settle();
	assert.equal(await h.outbox.flush("ordered"), false);
	await h.outbox
		.orderedSink(sink)
		.recordRuntimeEvent(event("ordered", "a-terminal", "run.completed"));
	assert.equal(recorded.length, 0);
	await h.outbox.publishTerminal(
		event("unrelated", "terminal", "run.completed"),
	);
	assert.deepEqual(
		recorded.map((e) => e.runId),
		["unrelated"],
	);
	const cold = new RuntimeEventOutbox({
		storage: h.storage as unknown as DurableObjectStorage,
		platform: async () => sink,
		waitUntil: () => {},
		scheduleRedrive: async () => {},
	});
	await cold.redrive();
	assert.equal(recorded.length, 1);
	failing = false;
	await cold.redrive();
	assert.deepEqual(
		recorded.slice(1).map((e) => e.kind),
		["tool.completed", "run.completed"],
	);
	assert.equal(h.storage.rows.size, 0);
}

// A large backlog is read in bounded, uncached pages, with terminals still
// fenced behind observations on later pages and stored under legacy keys.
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
		redrives: 0,
		firstDroppedAt: Date.now(),
	} satisfies LedgerOutboxEntry);
	for (let index = 0; index < 18; index++) {
		await h.storage.put(`${LEDGER_OUTBOX_PREFIX}z-legacy-${index}`, {
			event: event(index === 9 ? "commitments" : "another-run", String(index)),
			redrives: 0,
			firstDroppedAt: Date.now(),
			class: "observational",
		} satisfies LedgerOutboxEntry);
	}
	assert.equal(await h.outbox.redrive(), false);
	assert.deepEqual(
		h.recorded.filter((e) => e.runId === "commitments").map((e) => e.kind),
		["tool.completed", "run.completed"],
	);
	assert.equal(h.storage.rows.size, 0);
}

// Concurrent publish and terminal calls preserve invocation order even while the
// observational local put is pending. Concurrent sweeps cannot resurrect a row.
{
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const h = harness(null);
	const put = h.storage.put.bind(h.storage);
	h.storage.put = async (key, value) => {
		if (key.includes("tool")) await gate;
		await put(key, value);
	};
	const publication = h.outbox.publish(event("race", "tool"));
	const terminal = h.outbox.publishTerminal(
		event("race", "terminal", "run.completed"),
	);
	await Promise.resolve();
	assert.equal(h.recorded.length, 0);
	release();
	await Promise.all([publication, terminal]);
	await Promise.all([h.outbox.redrive(), h.outbox.redrive()]);
	assert.deepEqual(
		h.recorded.map((e) => e.kind),
		["tool.completed", "run.completed"],
	);
	assert.equal(h.storage.rows.size, 0);
}

// Exhaustion retains the original payload and terminal; recovery publishes both.
{
	let failing = true;
	const recorded: TediRuntimeEvent[] = [];
	const h = harness({
		async recordRuntimeEvent(e) {
			if (failing) throw Error("down");
			recorded.push(e);
			return null;
		},
	});
	await h.outbox.publish(event("exhausted", "tool"));
	await h.settle();
	await h.outbox.publishTerminal(
		event("exhausted", "terminal", "run.completed"),
	);
	for (let i = 0; i < OBSERVATIONAL_MAX_REDRIVES + 2; i++)
		await h.outbox.redrive();
	assert.equal(h.storage.rows.size, 2);
	assert.equal(recorded.length, 0);
	failing = false;
	await h.outbox.redrive();
	assert.deepEqual(
		recorded.map((e) => e.kind),
		["tool.completed", "run.completed"],
	);
}

// A broken delayed scheduler must not prevent an immediately deliverable
// terminal from closing the child after message.completed has landed.
{
	const storage = new FakeStorage();
	const recorded: TediRuntimeEvent[] = [];
	let scheduleCalls = 0;
	const outbox = new RuntimeEventOutbox({
		storage: storage as unknown as DurableObjectStorage,
		waitUntil: () => {},
		platform: async () => ({
			async recordRuntimeEvent(e) {
				recorded.push(e);
			},
		}),
		scheduleRedrive: async () => {
			scheduleCalls++;
			throw new Error("scheduler unavailable");
		},
	});
	await outbox.publishTerminal(event("scheduler", "3", "run.completed"));
	assert.deepEqual(
		recorded.map((e) => e.kind),
		["run.completed"],
	);
	assert.equal(scheduleCalls, 0, "successful send needs no delayed scheduler");
	assert.equal(storage.rows.size, 0);
}

// A durable terminal tells the owner the run is over so per-run state can go.
{
	const finished: string[] = [];
	const outbox = new RuntimeEventOutbox({
		storage: new FakeStorage() as unknown as DurableObjectStorage,
		waitUntil: () => {},
		platform: async () => ({ async recordRuntimeEvent() {} }),
		onTerminal: async (runId) => void finished.push(runId),
		scheduleRedrive: async () => {},
	});
	await outbox.publishTerminal(event("done-run", "3", "run.completed"));
	assert.deepEqual(finished, ["done-run"]);
}

// An already-failed observational row remains a barrier, but terminal
// publication must not synchronously retry every row a second time.
{
	const h = harness(null);
	let observationAttempts = 0;
	const sink = {
		async recordRuntimeEvent(e: TediRuntimeEvent) {
			if (e.kind === "tool.completed") {
				observationAttempts++;
				throw new Error("observation unavailable");
			}
			h.recorded.push(e);
		},
	};
	const outbox = new RuntimeEventOutbox({
		storage: h.storage as unknown as DurableObjectStorage,
		waitUntil: (promise) => h.pending.push(promise),
		platform: async () => sink,
		scheduleRedrive: async () => {},
	});
	await outbox.publish(event("blocked-terminal", "tool"));
	await h.settle();
	assert.equal(observationAttempts, 1);
	await outbox.publishTerminal(event("blocked-terminal", "3", "run.completed"));
	assert.equal(observationAttempts, 1, "terminal does not retry a failed row");
	assert.equal(h.recorded.length, 0, "terminal stays fenced behind evidence");
	assert.equal(h.storage.rows.size, 2, "both rows survive for redrive");
}

// Saturated evidence loss is explicit and durable across a cold outbox. It must
// never be mistaken for an empty successfully-drained queue.
{
	const h = harness(null, { fail: true });
	for (let i = 0; i < OBSERVATIONAL_PENDING_CAP; i++)
		await h.storage.put(`${LEDGER_OUTBOX_PREFIX}cap:${i}`, {
			event: event("cap", String(i)),
			redrives: 0,
			firstDroppedAt: 0,
			class: "observational",
		} satisfies LedgerOutboxEntry);
	await h.outbox.publish(event("overflow", "lost"));
	await h.settle();
	assert.equal(await h.outbox.flush("overflow"), false);
	const recorded: TediRuntimeEvent[] = [];
	const cold = new RuntimeEventOutbox({
		storage: h.storage as unknown as DurableObjectStorage,
		platform: async () => ({
			async recordRuntimeEvent(e) {
				recorded.push(e);
			},
		}),
		waitUntil: () => {},
		scheduleRedrive: async () => {},
	});
	await cold.publishTerminal(event("overflow", "terminal", "run.completed"));
	assert.equal(recorded.length, 0);
	assert.equal(await cold.flush("overflow"), false);
}

// IDs need not embed runId: actual event identity is authoritative for the barrier.
{
	const h = harness(null, { fail: true });
	await h.outbox.publish({
		...event("identity", "tool"),
		id: "opaque-provider-id",
	});
	await h.settle();
	assert.equal(await h.outbox.flush("identity"), false);
	await h.outbox.publishTerminal(
		event("identity", "terminal", "run.completed"),
	);
	assert.equal(h.storage.rows.size, 2);
}

// Cap reservation is global across runs. An unresolved background-only send has
// its durable barrier before eviction, and only its own confirmed success clears it.
{
	const rows = new Map<string, unknown>();
	for (let i = 0; i < OBSERVATIONAL_PENDING_CAP - 1; i++)
		rows.set(`${LEDGER_OUTBOX_PREFIX}seed:${i}`, {
			event: event("seed", String(i)),
			redrives: 0,
			firstDroppedAt: 0,
			class: "observational",
		});
	const storage = new FakeStorage();
	for (const [key, value] of rows) await storage.put(key, value);
	let release!: () => void;
	const wait = new Promise<void>((resolve) => {
		release = resolve;
	});
	const sink = {
		async recordRuntimeEvent() {
			await wait;
		},
	};
	const pending: Promise<unknown>[] = [];
	const original = new RuntimeEventOutbox({
		storage: storage as unknown as DurableObjectStorage,
		platform: async () => sink,
		waitUntil: (p) => {
			pending.push(p);
		},
		scheduleRedrive: async () => {},
	});
	await Promise.all([
		original.publish(event("first", "tool")),
		original.publish(event("second", "tool")),
	]);
	assert.equal(
		[...storage.rows.keys()].filter((k) => k.startsWith(LEDGER_OUTBOX_PREFIX))
			.length,
		OBSERVATIONAL_PENDING_CAP,
	);
	const confirmed: TediRuntimeEvent[] = [];
	const cold = new RuntimeEventOutbox({
		storage: storage as unknown as DurableObjectStorage,
		platform: async () => ({
			async recordRuntimeEvent(e) {
				confirmed.push(e);
			},
		}),
		waitUntil: () => {},
		scheduleRedrive: async () => {},
	});
	assert.equal(
		await cold.flush("second"),
		false,
		"cold barrier sees unresolved non-durable send",
	);
	await cold.publishTerminal(event("second", "terminal", "run.completed"));
	assert.equal(confirmed.length, 0);
	release();
	await Promise.all(pending);
	assert.equal(
		await cold.flush("second"),
		true,
		"only confirmed delivery clears the marker",
	);
}

// A failed hydration does not permanently poison the instance or admit payloads
// against an unknown queue size. Later publication retries the storage read.
{
	const h = harness(null);
	const list = h.storage.list.bind(h.storage);
	let count = 0;
	h.storage.list = async (opts) => {
		if (++count === 1) throw Error("storage temporarily unavailable");
		return list(opts);
	};
	await h.outbox.publish(event("hydrate", "one"));
	await h.settle();
	await h.outbox.publish(event("hydrate", "two"));
	await h.settle();
	assert.ok(count >= 2);
	assert.equal(await h.outbox.flush("hydrate"), true);
}

// Operator diagnostics read one exact run without publishing or exposing payloads.
{
	const h = harness(null, { fail: true });
	await h.outbox.publish(event("inspect", "tool"));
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
	assert.equal(snapshot.blockedPending, 0);
	assert.equal(snapshot.inFlight, 0);
	assert.ok(snapshot.oldestPendingAgeMs !== null);
	assert.equal(
		JSON.stringify(snapshot).includes("inspect-other"),
		false,
		"other runs and event payloads stay out of the response",
	);
	assert.equal(h.storage.rows.size, 3, "inspection does not mutate the queue");
}

// The same snapshot distinguishes an in-flight observation and a durable
// non-durable-send marker without waiting for or changing either one.
{
	const storage = new FakeStorage();
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const pending: Promise<unknown>[] = [];
	const outbox = new RuntimeEventOutbox({
		storage: storage as unknown as DurableObjectStorage,
		waitUntil: (promise) => pending.push(promise),
		platform: async () => ({
			async recordRuntimeEvent() {
				await gate;
			},
		}),
		scheduleRedrive: async () => {},
	});
	await outbox.publish(event("in-flight", "tool"));
	await storage.put("ledger-delivery-blocked:in-flight", { pending: 2 });
	const snapshot = await outbox.inspectRun("in-flight");
	assert.equal(snapshot.inFlight, 1);
	assert.equal(snapshot.blockedPending, 2);
	assert.equal(snapshot.observational, 1);
	release();
	await Promise.allSettled(pending);
}

// K2 fan-out starts only after the canonical API/D1 write resolves. It is a
// derivative lane: failure is reported but cannot retain or block ledger rows.
{
	let releaseCanonical!: () => void;
	const canonicalGate = new Promise<void>((resolve) => {
		releaseCanonical = resolve;
	});
	const order: string[] = [];
	const h = harness(
		{
			async recordRuntimeEvent() {
				await canonicalGate;
				order.push("canonical");
			},
		},
		{
			derivedEvents: {
				async publish() {
					order.push("derived");
				},
			},
		},
	);
	await h.outbox.publish(event("derived-order", "tool"));
	assert.deepEqual(order, []);
	releaseCanonical();
	await h.settle();
	assert.deepEqual(order, ["canonical", "derived"]);
	assert.equal(h.storage.rows.size, 0);
}

{
	const warnings: string[] = [];
	const realWarn = console.warn;
	console.warn = (line: unknown) => warnings.push(String(line));
	try {
		const h = harness(null, {
			derivedEvents: {
				async publish() {
					throw new K2PublishError("K2 unavailable", true, 3);
				},
			},
		});
		await h.outbox.publish(event("derived-failure", "tool"));
		await h.settle();
		assert.equal(h.storage.rows.size, 0, "K2 never gates canonical cleanup");
		const line = warnings.find((w) =>
			w.includes("k2_derived_event_publish_failed"),
		);
		assert.ok(line);
		assert.deepEqual(
			(({ eventId, k2Error, retryable, attempts }) => ({
				eventId,
				k2Error,
				retryable,
				attempts,
			}))(JSON.parse(line)),
			{
				eventId: event("derived-failure", "tool").id,
				k2Error: "K2 unavailable",
				retryable: true,
				attempts: 3,
			},
		);
	} finally {
		console.warn = realWarn;
	}
}

// The actual mirror must retain a selectively failing assistant row across eviction.
for (const failed of [false, true]) {
	let unavailable = true;
	const canonical = new Map<string, TediRuntimeEvent>();
	const accepted: TediRuntimeEvent[] = [];
	const sink = {
		async recordRuntimeEvent(e: TediRuntimeEvent) {
			if (unavailable && e.kind === "message.completed")
				throw new Error("assistant row unavailable");
			if (!canonical.has(e.id!)) accepted.push(e);
			canonical.set(e.id!, e);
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
	const cold = new RuntimeEventOutbox({
		storage: h.storage as unknown as DurableObjectStorage,
		platform: async () => sink,
		waitUntil: () => {},
		scheduleRedrive: async () => {},
	});
	assert.equal(await cold.redrive(), true);
	assert.equal(accepted.length, 2, "terminal cannot overtake the absent reply");
	unavailable = false;
	assert.equal(await cold.redrive(), false);
	assert.equal(
		await cold.redrive(),
		false,
		"repeated sweep does not duplicate delivery",
	);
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

// Optional telemetry saturation must not discard the only recoverable answer.
{
	const h = harness(null, { fail: true });
	for (let i = 0; i < OBSERVATIONAL_PENDING_CAP; i++)
		await h.outbox.publish(event("busy", `tool-${i}`));
	await h.settle();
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
}

// Even a failed local reply put cannot silently permit canonical completion.
// A durable unresolved-delivery marker keeps the barrier after eviction.
{
	const h = harness({
		async recordRuntimeEvent(e) {
			if (e.kind === "message.completed")
				throw new Error("reply API unavailable");
			assert.notEqual(e.kind, "run.completed");
		},
	});
	const put = h.storage.put.bind(h.storage);
	h.storage.put = async (key, value) => {
		if (key.endsWith(":2")) throw new Error("reply storage unavailable");
		await put(key, value);
	};
	const platform: RuntimeEventSink = { recordRuntimeEvent: async () => {} };
	const sink = h.outbox.orderedSink(platform);
	await sink.recordRuntimeEvent(
		event("storage-failure", "2", "message.completed"),
	);
	await h.settle();
	await sink.recordRuntimeEvent(event("storage-failure", "3", "run.completed"));
	const cold = new RuntimeEventOutbox({
		storage: h.storage as unknown as DurableObjectStorage,
		platform: async () => ({
			recordRuntimeEvent: async () => {
				assert.fail("unconfirmed reply must block terminal");
			},
		}),
		waitUntil: () => {},
		scheduleRedrive: async () => {},
	});
	assert.equal(await cold.redrive(), true);
	assert.equal((await cold.inspectRun("storage-failure")).blockedPending, 1);
}

// Storage can recover between losing the reply+marker and saving the terminal.
// The terminal must carry forward the unresolved blocker across a cold restart.
{
	let storageUnavailable = true;
	const h = harness(null, { fail: true });
	const put = h.storage.put.bind(h.storage);
	h.storage.put = async (key, value) => {
		if (storageUnavailable)
			throw new Error("all storage temporarily unavailable");
		await put(key, value);
	};
	const platform: RuntimeEventSink = { recordRuntimeEvent: async () => {} };
	const sink = h.outbox.orderedSink(platform);
	await sink.recordRuntimeEvent(event("lost-marker", "2", "message.completed"));
	await h.settle();
	assert.equal(h.storage.rows.size, 0);
	storageUnavailable = false;
	await sink.recordRuntimeEvent(event("lost-marker", "3", "run.completed"));
	const cold = new RuntimeEventOutbox({
		storage: h.storage as unknown as DurableObjectStorage,
		platform: async () => ({
			recordRuntimeEvent: async () => {
				assert.fail("lost reply must remain unresolved after eviction");
			},
		}),
		waitUntil: () => {},
		scheduleRedrive: async () => {},
	});
	assert.equal(await cold.redrive(), true);
	assert.equal((await cold.inspectRun("lost-marker")).blockedPending, 1);
}

// A late success for another non-durable send cannot clear an unknown lost reply.
{
	let storageUnavailable = true;
	let release!: () => void;
	const delayed = new Promise<void>((resolve) => {
		release = resolve;
	});
	const sink: RuntimeEventSink = {
		async recordRuntimeEvent(e) {
			if (e.kind === "message.completed") throw new Error("reply unavailable");
			if (e.kind === "tool.completed") await delayed;
			else assert.fail("terminal must remain fenced");
		},
	};
	const h = harness(sink);
	const put = h.storage.put.bind(h.storage);
	h.storage.put = async (key, value) => {
		if (storageUnavailable) throw new Error("storage unavailable");
		await put(key, value);
	};
	await h.outbox.publish(event("late-send", "tool"));
	await h.outbox
		.orderedSink(sink)
		.recordRuntimeEvent(event("late-send", "2", "message.completed"));
	storageUnavailable = false;
	// Terminal persistence restores the unknown blocker before flush waits for
	// the old tool send, which can now decrement the ordinary pending counter.
	const terminal = h.outbox.publishTerminal(
		event("late-send", "3", "run.completed"),
	);
	while (!h.storage.rows.has("ledger-outbox:late-send:3"))
		await new Promise((resolve) => setTimeout(resolve, 0));
	release();
	await terminal;
	await h.settle();
	const cold = new RuntimeEventOutbox({
		storage: h.storage as unknown as DurableObjectStorage,
		platform: async () => sink,
		waitUntil: () => {},
		scheduleRedrive: async () => {},
	});
	assert.equal(await cold.redrive(), true);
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
	assert.equal(h.storage.rows.size, 1);
	assert.equal((await h.outbox.inspectRun("other-run")).observational, 1);
	await h.outbox.redriveRun("replayed");
	assert.equal(
		h.recorded.length,
		6,
		"replaying an acknowledged run adds no events",
	);
}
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
	assert.equal((await h.outbox.inspectRun("still-unavailable")).terminal, 1);
	assert.equal((await h.outbox.inspectRun("still-unavailable")).maxRedrives, 2);
}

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
	assert.deepEqual(
		(await h.storage.get<LedgerOutboxEntry>(`${LEDGER_OUTBOX_PREFIX}${row.id}`))
			?.event,
		row,
	);
	await h.outbox.redrive();
	assert.deepEqual(h.recorded, [row]);
	await h.outbox.ensureRedrive();
	assert.equal(h.redrives, 1, "a drained runtime must return to silence");
}

// A reset between a durable tool.started and its completion discards the
// isolate. The next one closes the call before the run's terminal is visible.
{
	const storage = new FakeStorage();
	const dying = new RuntimeEventOutbox({
		storage: storage as unknown as DurableObjectStorage,
		waitUntil: () => {},
		platform: async () => ({ recordRuntimeEvent: () => new Promise(() => {}) }),
		scheduleRedrive: async () => {},
	});
	await dying.publish(event("reset", "tool.0.started", "tool.started"));
	await dying.publish(event("reset", "tool.1.started", "tool.started"));
	await dying.publish(event("reset", "tool.1.completed"));
	const recorded: TediRuntimeEvent[] = [];
	const cold = new RuntimeEventOutbox({
		storage: storage as unknown as DurableObjectStorage,
		waitUntil: () => {},
		platform: async () => ({
			async recordRuntimeEvent(e) {
				recorded.push(e);
			},
		}),
		scheduleRedrive: async () => {},
	});
	assert.equal(await cold.flush("reset"), true);
	await cold.publishTerminal(event("reset", "3", "run.completed"));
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
	assert.equal(recorded.at(-1)?.kind, "run.completed");
	assert.equal(storage.rows.size, 0);
}
