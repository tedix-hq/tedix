import assert from "node:assert/strict";
import type { ParentMaintenanceTask } from "./pi-parent-maintenance";
import type { ParentServiceOperation } from "./pi-parent-service-admission";
import { admitTediNativeRecovery } from "./pi-recovery";
const bunTestModule = "bun:test";
const { mock } = await import(bunTestModule);

// Only provider/network/framework boundaries are faked. Exercise the actual
// application delivery state machine against a storage image surviving restarts.
class FakeChat {
	static latest: FakeChat;
	direct!: (thread: any, message: any) => Promise<void>;
	constructor() {
		FakeChat.latest = this;
	}
	onDirectMessage(fn: any) {
		this.direct = fn;
	}
	onNewMention() {}
	onSubscribedMessage() {}
	onNewMessage() {}
	onAction() {}
	async initialize() {}
	webhooks = { telegram: async () => new Response("ok") };
}
const locks = new Set<string>();
const state = {
	async acquireLock(id: string) {
		if (locks.has(id)) return null;
		locks.add(id);
		return { threadId: id, token: id, expiresAt: Date.now() + 30_000 };
	},
	async releaseLock(lock: any) {
		locks.delete(lock.threadId);
	},
};
let recoveredThread: any;
mock.module("chat", () => ({
	Chat: FakeChat,
	ConsoleLogger: class {},
	ThreadImpl: { fromJSON: () => recoveredThread },
}));
mock.module("@chat-adapter/telegram", () => ({
	TelegramAdapter: class {
		botUserId = "bot-1";
	},
}));
mock.module("agents/chat-sdk", () => ({
	ChatSdkStateAgent: class {},
	createChatSdkState: (config: any) => {
		assert.equal(config.lockHeartbeat, true);
		return state;
	},
}));
const { ParentMaintenanceServices } = await import("./pi-parent-maintenance");
const { PiTelegram, consumeTelegramTurnStream } = await import("./pi-telegram");

class Storage {
	rows = new Map<string, any>();
	kv = {
		list: ({ prefix }: { prefix: string }) =>
			new Map([...this.rows].filter(([key]) => key.startsWith(prefix))),
	};
	crash?: (key: string, value: any) => "before" | "after" | undefined;
	async get<T>(key: string): Promise<T | undefined> {
		const value = this.rows.get(key);
		return value === undefined ? undefined : structuredClone(value);
	}
	async put(key: string, value: any) {
		const crash = this.crash?.(key, value);
		if (crash === "before") throw new Error("eviction");
		this.rows.set(key, structuredClone(value));
		if (crash === "after") throw new Error("eviction");
	}
	async transaction<T>(fn: (tx: Storage) => Promise<T>): Promise<T> {
		return fn(this);
	}
	async list<T>({ prefix, startAfter, limit }: any): Promise<Map<string, T>> {
		return new Map(
			[...this.rows]
				.filter(
					([key]) =>
						key.startsWith(prefix) && (!startAfter || key > startAfter),
				)
				.sort(([a], [b]) => a.localeCompare(b))
				.slice(0, limit)
				.map(([key, value]) => [key, structuredClone(value)]),
		);
	}
}
const options = {
	token: "123:fake",
	userName: "testbot",
	secretToken: "verified-provider-secret",
};
const author = {
	userId: "human-1",
	userName: "alice",
	fullName: "Alice",
	isMe: false,
	isBot: false,
};
const message = {
	id: "message-1",
	author,
	text: "hello",
	attachments: [],
	isMention: false,
};
function telegramFixture() {
	const storage = new Storage();
	let modelAdmissions = 0;
	const chunks: string[] = [];
	const thread = {
		id: "telegram:123",
		channelId: "telegram:123",
		isDM: true,
		toJSON: () => ({
			_type: "chat:Thread",
			adapterName: "telegram",
			id: "telegram:123",
			channelId: "telegram:123",
			isDM: true,
		}),
		subscribe: async () => {},
		startTyping: async () => {},
		async post(body: { markdown: string }) {
			chunks.push(body.markdown);
			return { id: `sent-${chunks.length}` };
		},
	};
	recoveredThread = thread;
	const host = {
		assertRuntimeActive: async () => {},
		admitAccepted: async () => null,
		assertOriginal: async () => {},
		assertActive: async () => {},
		completeOriginal: async () => {},
		storage: storage as any,
		subAgent: async () => ({}) as any,
		resolveFiber: async () => true,
		async startFiber(_name: string, fn: any) {
			await fn({ stash() {}, signal: new AbortController().signal });
			return { accepted: true, status: "completed" };
		},
		async runTurn(turn: any) {
			modelAdmissions++;
			assert.equal(turn.metadata.principal.id, "human-1");
			assert.equal(turn.sessionKey, "telegram:telegram:123");
			return "Hello Alice";
		},
	};
	const create = () => new PiTelegram(host as any, options);
	return {
		storage,
		host,
		chunks,
		accept: () => {
			create();
			return FakeChat.latest.direct(thread, message);
		},
		recover: () => create().recoverPending(),
		counts: () => ({ modelAdmissions, sends: chunks.length }),
	};
}
const tests: [string, () => Promise<void>][] = [];
function test(name: string, fn: () => Promise<void>) {
	tests.push([name, fn]);
}

test("Telegram keeps an emoji intact at the reply chunk limit", async () => {
	const f = telegramFixture();
	const prefix = "a".repeat(3499);
	const suffix = "😀more";
	f.host.runTurn = async () => prefix + suffix;
	await f.accept();
	assert.deepEqual(f.chunks, [prefix, suffix]);
});

test("eviction after persisted ingress before fiber admission resumes once with immutable identity", async () => {
	const f = telegramFixture();
	f.host.startFiber = async () => {
		throw new Error("eviction");
	};
	await assert.rejects(f.accept(), /eviction/);
	assert.deepEqual(f.counts(), { modelAdmissions: 0, sends: 0 });
	await f.recover();
	assert.deepEqual(f.counts(), { modelAdmissions: 1, sends: 1 });
	await f.recover();
	assert.deepEqual(f.counts(), { modelAdmissions: 1, sends: 1 });
});

test("native owned answer survives eviction before send fence without another model admission", async () => {
	const f = telegramFixture();
	f.storage.crash = (_key, value) =>
		value.stage === "sending" ? "before" : undefined;
	await assert.rejects(f.accept(), /eviction/);
	assert.deepEqual(f.counts(), { modelAdmissions: 1, sends: 0 });
	f.storage.crash = undefined;
	await f.recover();
	assert.equal(f.counts().modelAdmissions, 1);
	assert.deepEqual(f.chunks, ["Hello Alice"]);
});

test("eviction after send fence before external send is uncertain and never automatically replays", async () => {
	const f = telegramFixture();
	f.storage.crash = (_key, value) =>
		value.stage === "sending" ? "after" : undefined;
	await assert.rejects(f.accept(), /eviction/);
	f.storage.crash = undefined;
	await f.recover();
	assert.deepEqual(f.counts(), { modelAdmissions: 1, sends: 0 });
	assert.equal([...f.storage.rows.values()][0].stage, "uncertain");
});

test("lost send acknowledgment becomes uncertain instead of repeating Telegram delivery", async () => {
	const f = telegramFixture();
	f.storage.crash = (_key, value) =>
		value.stage === "answered" && value.nextChunk > 0 ? "before" : undefined;
	await assert.rejects(f.accept(), /eviction/);
	assert.deepEqual(f.counts(), { modelAdmissions: 1, sends: 1 });
	f.storage.crash = undefined;
	await f.recover();
	assert.deepEqual(f.counts(), { modelAdmissions: 1, sends: 1 });
	assert.equal([...f.storage.rows.values()][0].stage, "uncertain");
});

test("SSE consumes exact terminal answer and fails closed without a terminal receipt", async () => {
	const deltas: string[] = [];
	const response = new Response(
		'data: {"kind":"delta","text":"Hello"}\n\ndata: {"kind":"done","text":"Hello Alice"}\n\n',
	);
	assert.equal(
		await consumeTelegramTurnStream(response, (text) => deltas.push(text)),
		"Hello Alice",
	);
	assert.deepEqual(deltas, ["Hello"]);
	await assert.rejects(
		consumeTelegramTurnStream(
			new Response('data: {"kind":"delta","text":"partial"}\n\n'),
		),
		/terminal/,
	);
});

test("malformed Telegram SSE rejects and cancels the stream", async () => {
	let cancelled = false;
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(new TextEncoder().encode("data: {bad\n\n"));
		},
		cancel() {
			cancelled = true;
			throw new Error("cancellation failed");
		},
	});
	await assert.rejects(consumeTelegramTurnStream(new Response(stream)), {
		message: "Telegram turn stream frame malformed",
	});
	assert.equal(cancelled, true);
	assert.equal(stream.locked, false);
});

function maintenanceFixture() {
	const storage = new Storage();
	const rows = new Map<string, any>();
	let serial = 0;
	let runs = 0;
	function insert(
		type: string,
		interval: number,
		callback: string,
		payload: any,
	) {
		const row = {
			id: `s-${++serial}`,
			type,
			time: Date.now() / 1000,
			callback,
			payload,
			...(type === "interval" ? { intervalSeconds: interval } : {}),
		};
		rows.set(row.id, row);
		return row;
	}
	const host = {
		assertRuntimeActive: async () => {},
		admitAccepted: async () => null,
		assertOriginal: async () => {},
		assertActive: async () => {},
		completeOriginal: async () => {},
		storage: storage as any,
		dailyLogHasWork: () => true,
		isCanonical: async () => true,
		isPaused: async () => false,
		run: async (
			taskId: ParentMaintenanceTask,
			operation: ParentServiceOperation,
		) => {
			runs++;
			return {
				status: "acknowledged" as const,
				operationId: operation.operationId,
				requestHash: operation.requestHash,
				taskId,
				acknowledgmentId: "fixture-effect",
				receiptHash: "a".repeat(64),
			};
		},
		listSchedules: async () => [...rows.values()],
		getScheduleById: async (id: string) => rows.get(id),
		cancelSchedule: async (id: string) => rows.delete(id),
		schedule: async (_at: Date, cb: string, payload: any) =>
			insert("scheduled", 0, cb, payload),
		scheduleEvery: async (interval: number, cb: string, payload: any) =>
			insert("interval", interval, cb, payload),
	};
	return {
		storage,
		rows,
		host,
		create: () => new ParentMaintenanceServices(host as any),
		runs: () => runs,
		dailyLogSchedules: () =>
			[...rows.values()].filter(
				(row) => row.payload.taskId === "isolate-daily-log-flush",
			),
	};
}
test("repeated maintenance wakes and bridge retries keep one schedule per cadence", async () => {
	const f = maintenanceFixture();
	await f.create().ensure();
	const initialSchedules = [...f.rows.keys()];
	await f.create().ensure();
	assert.deepEqual([...f.rows.keys()], initialSchedules);
	const [row] = f.dailyLogSchedules();
	assert.ok(row);
	await f.create().run(row.payload, row);
	await f.create().run(row.payload, row);
	assert.deepEqual(
		f
			.dailyLogSchedules()
			.filter((row) => row.type === "interval")
			.map((row) => row.intervalSeconds),
		[300],
	);
	assert.equal(f.runs(), 1);
});

test("maintenance records written with the removed legacy fields are rewritten without them", async () => {
	const f = maintenanceFixture();
	const key = "tedix:pi:maintenance:v1:isolate-daily-log-flush";
	await f.storage.put(key, {
		nextRunAt: 1_234,
		legacyScheduleIds: ["old"],
		legacyCancelled: true,
	});
	await f.create().ensure();
	const record = f.storage.rows.get(key);
	assert.equal("legacyScheduleIds" in record, false);
	assert.equal("legacyCancelled" in record, false);
	assert.equal(record.nextRunAt, 1_234);
});

function recoveryStorage() {
	const storage = new Storage();
	let serial = Promise.resolve();
	return {
		transaction<T>(fn: (transaction: any) => Promise<T>): Promise<T> {
			const next = serial.then(() => fn(storage));
			serial = next.then(
				() => undefined,
				() => undefined,
			);
			return next;
		},
	};
}
test("native recovery bounds age, stalls, and OOM retries", async () => {
	const storage = recoveryStorage();
	async function observe(
		runId: string,
		now: number,
		progress: string,
		oom = false,
	) {
		const result = await admitTediNativeRecovery(
			storage as any,
			runId,
			{ createdAt: 0, progress, now, oom },
			async () => true,
		);
		return result.allowed ? "allowed" : result.reason;
	}
	assert.equal(await observe("run-progress", 299_999, "entry-1"), "allowed");
	assert.equal(
		await observe("run-progress", 300_000, "entry-1"),
		"no_progress",
	);
	assert.equal(await observe("run-progress", 300_000, "entry-2"), "allowed");
	assert.equal(await observe("run-progress", 900_000, "entry-3"), "age");
	for (let i = 0; i < 3; i++)
		assert.equal(await observe("run-oom", i, "entry-1", true), "allowed");
	assert.equal(await observe("run-oom", 3, "entry-1", true), "oom");
});
test("concurrent native recovery budget claims cannot exceed 200 and denied authority remains denied", async () => {
	const storage = recoveryStorage();
	const results = await Promise.all(
		Array.from({ length: 205 }, () =>
			admitTediNativeRecovery(
				storage as any,
				"bounded-run",
				{ createdAt: 0, progress: "entry-1", now: 1 },
				async () => true,
			),
		),
	);
	assert.equal(results.filter((result) => result.allowed).length, 200);
	const rejected = await admitTediNativeRecovery(
		storage as any,
		"denied-run",
		{ createdAt: 0, progress: "entry-1", now: 1 },
		async () => false,
	);
	assert.equal(rejected.allowed ? "allowed" : rejected.reason, "authority");
});

test("daily log schedules pause when drained, preserve unresolved effects, and resume on enqueue", async () => {
	const f = maintenanceFixture();
	const service = f.create();
	f.host.dailyLogHasWork = () => false;
	await service.ensure();
	assert.equal(f.dailyLogSchedules().length, 0);
	f.host.dailyLogHasWork = () => true;
	await service.wakeDailyLogFlush();
	const [row] = f.dailyLogSchedules();
	assert.ok(row);
	const run = f.host.run;
	f.host.run = async (...args) => {
		const result = await run(...args);
		f.host.dailyLogHasWork = () => false;
		return result;
	};
	await service.run(row.payload, row);
	assert.equal(f.dailyLogSchedules().length, 0);
	const fireKey = "tedix:pi:maintenance:fire:older";
	f.storage.rows.set(fireKey, {
		operation: { input: { taskId: "isolate-daily-log-flush" } },
		stage: "uncertain",
	});
	await service.ensure();
	assert.equal(f.dailyLogSchedules().length, 1);
	f.storage.rows.delete(fireKey);
	await service.ensure();
	assert.equal(f.dailyLogSchedules().length, 0);
});

for (const [name, fn] of tests) {
	locks.clear();
	try {
		await fn();
	} catch (cause) {
		throw new Error(name, { cause });
	}
}
