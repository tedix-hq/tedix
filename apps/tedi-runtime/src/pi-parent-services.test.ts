import assert from "node:assert/strict";
const bunTestModule = "bun:test";
const { mock } = await import(bunTestModule);
class ChatBoundary {
	static latest: ChatBoundary;
	direct!: (...args: any[]) => Promise<void>;
	constructor(_config: unknown) {
		ChatBoundary.latest = this;
	}
	onDirectMessage(fn: any) {
		this.direct = fn;
	}
	onNewMention(_fn: any) {}
	onSubscribedMessage(_fn: any) {}
	onNewMessage(_pattern: any, _fn: any) {}
	onAction(_fn: any) {}
	async initialize() {}
	webhooks = { telegram: async () => new Response("ok") };
}
let recoveredThread: any;
mock.module("chat", () => ({
	Chat: ChatBoundary,
	ConsoleLogger: class {},
	ThreadImpl: { fromJSON: () => recoveredThread },
}));
mock.module("@chat-adapter/telegram", () => ({
	createTelegramAdapter: () => ({ botUserId: "bot" }),
}));
mock.module("agents/chat-sdk", () => ({
	ChatSdkStateAgent: class {},
	createChatSdkState: () => ({
		acquireLock: async () => ({}),
		releaseLock: async () => {},
	}),
}));
const { ParentMaintenanceServices, maintenanceCompletionReceiptHash } =
	await import("./pi-parent-maintenance");
const { PiTelegram } = await import("./pi-telegram");
import type { MaintenanceEffectReceipt } from "./pi-parent-maintenance";
import type {
	ParentServiceOperation,
	ParentServiceClaim,
} from "./pi-parent-service-admission";
class Storage {
	rows = new Map<string, any>();
	sql: any = { exec: () => ({ toArray: () => [] }) };
	async transaction<T>(fn: (transaction: Storage) => Promise<T>): Promise<T> {
		return fn(this);
	}
	async get<T>(key: string): Promise<T | undefined> {
		const row = this.rows.get(key);
		return row === undefined ? undefined : structuredClone(row);
	}
	async put(key: string, value: any) {
		this.rows.set(key, structuredClone(value));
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
				.map(([key, row]) => [key, structuredClone(row)]),
		);
	}
}
function admission(selected = true) {
	let active = true;
	const claims = new Map<string, ParentServiceOperation>();
	const completed = new Set<string>();
	let admits = 0;
	return {
		revoke() {
			active = false;
		},
		get admits() {
			return admits;
		},
		get completes() {
			return completed.size;
		},
		async assertRuntimeActive() {
			if (!active) throw new Error("held");
		},
		async admitAccepted(
			op: ParentServiceOperation,
		): Promise<ParentServiceClaim> {
			if (!active) throw new Error("held");
			admits++;
			if (!claims.has(op.operationId))
				claims.set(op.operationId, structuredClone(op));
			return selected ? { generation: 7 } : null;
		},
		async assertOriginal(
			op: ParentServiceOperation,
			claim: ParentServiceClaim,
		) {
			if (
				JSON.stringify(claims.get(op.operationId)) !== JSON.stringify(op) ||
				(selected ? claim?.generation !== 7 : claim !== null)
			)
				throw new Error("original claim missing");
		},
		async assertActive(op: ParentServiceOperation, claim: ParentServiceClaim) {
			await this.assertOriginal(op, claim);
			if (!active) throw new Error("held");
		},
		async completeOriginal(
			op: ParentServiceOperation,
			claim: ParentServiceClaim,
		) {
			await this.assertOriginal(op, claim);
			completed.add(op.operationId);
		},
	};
}
const author = {
	userId: "1001",
	userName: "alice",
	fullName: "Alice",
	isMe: false,
	isBot: false,
};
const message = { id: "m1", text: "hello", author, attachments: [] };
function telegram(
	selected = true,
	turnPolicy?: () => Record<string, unknown> | null,
	ownerLocal = false,
) {
	const storage = new Storage(),
		gate = admission(selected);
	const trusts: string[] = [];
	let sends = 0;
	let fibers = 0;
	const hooks: {
		afterTyping?: () => void;
		afterSend?: () => void;
		afterModel?: () => void;
		beforeComplete?: () => void;
	} = {};
	const thread: any = {
		id: "telegram:1",
		channelId: "channel",
		isDM: true,
		toJSON: () => ({ id: "telegram:1", channelId: "channel", isDM: true }),
		startTyping: async () => hooks.afterTyping?.(),
		post: async () => {
			sends++;
			hooks.afterSend?.();
			return { id: `ack${sends}` };
		},
	};
	recoveredThread = thread;
	const service = new PiTelegram(
		{
			...gate,
			completeOriginal: async (
				operation: ParentServiceOperation,
				claim: ParentServiceClaim,
			) => {
				hooks.beforeComplete?.();
				await gate.completeOriginal(operation, claim);
			},
			storage,
			subAgent: async () => ({}),
			resolveFiber: async () => true,
			startFiber: async (_name: string, fn: any) => {
				fibers++;
				await fn({ stash() {} });
			},
			turnPolicy,
			runTurn: async (turn: { trust: string }) => {
				trusts.push(turn.trust);
				hooks.afterModel?.();
				return "x".repeat(8000);
			},
		} as any,
		{ token: "token", userName: "bot", secretToken: "secret", ownerLocal },
	);
	return {
		service,
		storage,
		gate,
		hooks,
		trusts,
		get sends() {
			return sends;
		},
		get fibers() {
			return fibers;
		},
		accept: (msg = message) => ChatBoundary.latest.direct(thread, msg),
	};
}
{
	const closed = telegram(true, () => ({ dmPolicy: "disabled" }));
	await closed.accept();
	assert.equal(closed.gate.admits, 0);
	assert.equal(closed.fibers, 0);
	const bot = telegram(true, () => ({ dmPolicy: "open" }));
	await bot.accept({ ...message, author: { ...author, isBot: true } });
	assert.equal(bot.gate.admits, 0);
	const listed = telegram(true, () => ({
		dmPolicy: "allowlist",
		allowFrom: ["1001"],
	}));
	await listed.accept();
	await listed.accept({
		...message,
		id: "m2",
		author: { ...author, userId: "mallory", userName: "mallory" },
	});
	assert.deepEqual(listed.trusts, ["trusted", "untrusted"]);
}
{
	const f = telegram();
	await f.accept();
	assert.equal(f.gate.completes, 1);
	assert.deepEqual(f.trusts, ["untrusted"]);
	await f.accept();
	assert.equal(f.sends, 3);
	assert.equal(f.gate.admits, 1);
	await assert.rejects(
		f.accept({ ...message, text: "changed" }),
		/input changed/,
	);
	await assert.rejects(
		f.accept({ ...message, author: { ...author, userId: "mallory" } }),
		/input changed/,
	);
}
{
	const f = telegram();
	f.gate.revoke();
	await assert.rejects(f.accept(), /held/);
	assert.equal(f.fibers, 0);
	assert.equal(f.storage.rows.size, 0);
}
{
	const f = telegram();
	f.hooks.afterTyping = () => f.gate.revoke();
	await assert.rejects(f.accept(), /held/);
	assert.equal(f.trusts.length, 0);
	await assert.rejects(f.service.recoverPending(), /held/);
	assert.equal(f.gate.admits, 1);
}
{
	const f = telegram();
	f.hooks.afterModel = () => f.gate.revoke();
	await assert.rejects(f.accept(), /held/);
	assert.equal(f.sends, 0);
}
{
	const f = telegram();
	f.hooks.afterSend = () => f.gate.revoke();
	await assert.rejects(f.accept(), /held/);
	assert.equal(f.gate.completes, 0);
	const record = [...f.storage.rows.values()][0];
	assert.deepEqual(record.messageIds, ["ack1"]);
	await assert.rejects(f.service.recoverPending(), /held/);
	assert.equal(f.sends, 1);
}
{
	const f = telegram();
	f.hooks.afterSend = () => {
		if (f.sends === 3) f.gate.revoke();
	};
	await f.accept();
	assert.equal(f.gate.completes, 1);
	await f.service.recoverPending();
	assert.equal(f.sends, 3);
}
{
	const f = telegram();
	f.hooks.beforeComplete = () => {
		f.gate.revoke();
		throw new Error("completion storage unavailable");
	};
	await assert.rejects(f.accept(), /completion storage unavailable/);
	const [key, known] = [...f.storage.rows][0]!;
	delete f.hooks.beforeComplete;
	const { claim, ...withoutClaim } = known;
	await f.storage.put(key, withoutClaim);
	await assert.rejects(f.service.recoverPending(), /original admission/);
	await f.storage.put(key, { ...known, claim: { generation: 99 } });
	await assert.rejects(f.service.recoverPending(), /original claim/);
	assert.equal(f.gate.completes, 0);
	await f.storage.put(key, { ...withoutClaim, claim });
	await f.service.recoverPending();
	assert.equal(f.gate.completes, 1);
	assert.equal(f.sends, 3);
	assert.equal(f.trusts.length, 1);
	assert.equal(f.fibers, 1);
}
{
	const f = telegram(false);
	await f.accept();
	assert.equal(f.gate.completes, 1);
}
{
	const f = telegram(true, undefined, true);
	f.hooks.afterSend = () => {
		throw new Error("Provider error with private bot credential");
	};
	await assert.rejects(f.accept(), /^Error: Telegram delivery failed$/);
	const [record] = f.storage.rows.values();
	assert.equal(record.stage, "uncertain");
	assert.equal(record.error, "Telegram delivery failed");
}
function maintenance() {
	const storage = new Storage(),
		gate = admission();
	let runs = 0;
	const faults: {
		failRun?: (operation: ParentServiceOperation) => boolean;
		revokeAfterRun?: boolean;
		outcome?: "void" | "uncertain" | "foreign";
		failComplete?: boolean;
		interruptBeforeRun?: boolean;
	} = {};
	const journal = new Map<string, MaintenanceEffectReceipt>();
	const host = {
		...gate,
		storage,
		assertActive: async (...args: Parameters<typeof gate.assertActive>) => {
			if (faults.interruptBeforeRun)
				throw new Error("interrupted after admission");
			await gate.assertActive(...args);
		},
		dailyLogHasWork: () => true,
		isCanonical: async () => true,
		schedule: async () => {
			throw new Error("unused");
		},
		scheduleEvery: async () => {
			throw new Error("unused");
		},
		getScheduleById: async () => undefined,
		listSchedules: async () => [],
		cancelSchedule: async () => true,
		run: async (taskId: string, operation: ParentServiceOperation) => {
			runs++;
			if (faults.revokeAfterRun) gate.revoke();
			if (faults.failRun?.(operation))
				throw new Error("lost task acknowledgment");
			if (faults.outcome === "void") return undefined;
			if (faults.outcome === "uncertain")
				return {
					status: "uncertain",
					operationId: operation.operationId,
					requestHash: operation.requestHash,
					taskId,
					reason: "timeout",
				};
			const receipt = {
				status: "acknowledged" as const,
				operationId: operation.operationId,
				requestHash: operation.requestHash,
				taskId: taskId as MaintenanceEffectReceipt["taskId"],
				acknowledgmentId: `effect:${operation.operationId}`,
				receiptHash: "a".repeat(64),
			};
			journal.set(operation.operationId, structuredClone(receipt));
			return faults.outcome === "foreign"
				? { ...receipt, operationId: "foreign-fire" }
				: receipt;
		},
		completeOriginal: async (
			operation: ParentServiceOperation,
			claim: ParentServiceClaim,
			receipt: { terminal: "completed"; receiptHash: string },
		) => {
			if (faults.failComplete) throw new Error("terminal journal unavailable");
			const actual = journal.get(operation.operationId);
			assert.ok(actual, "actual effect journal missing");
			assert.equal(
				receipt.receiptHash,
				await maintenanceCompletionReceiptHash(operation, actual),
				"completion receipt differs from effect journal",
			);
			await gate.completeOriginal(operation, claim);
		},
	};
	return {
		service: new ParentMaintenanceServices(host as any),
		gate,
		storage,
		faults,
		get runs() {
			return runs;
		},
	};
}
const payload = { taskId: "isolate-daily-log-flush" as const };
const schedule = {
	id: "native-tick",
	callback: "onParentMaintenance",
	payload,
	type: "interval" as const,
	time: 172800,
	intervalSeconds: 300,
};
{
	const f = maintenance();
	await assert.rejects(
		f.service.run(payload, undefined as any),
		/schedule identity/,
	);
	assert.equal(f.gate.admits, 0);
}
{
	const f = maintenance();
	f.faults.revokeAfterRun = true;
	await f.service.run(payload, schedule);
	assert.equal(f.gate.completes, 1);
	await f.service.run(payload, schedule);
	assert.equal(f.runs, 1);
	assert.equal(f.gate.admits, 1);
}
{
	const f = maintenance();
	f.gate.revoke();
	await assert.rejects(f.service.ensure(), /held/);
	await assert.rejects(f.service.run(payload, schedule), /held/);
	assert.equal(f.runs, 0);
	assert.equal(f.storage.rows.size, 0);
}

for (const [outcome, error] of [
	["void", /acknowledgment missing/],
	["uncertain", /effect remains uncertain/],
	["foreign", /original identity changed/],
] as const) {
	const f = maintenance();
	f.faults.outcome = outcome;
	await assert.rejects(f.service.run(payload, schedule), error);
	assert.equal(f.gate.completes, 0);
	delete f.faults.outcome;
	await f.service.run(payload, schedule);
	assert.equal(f.gate.completes, 1);
	assert.equal(f.gate.admits, 1);
}
{
	const f = maintenance();
	f.faults.failComplete = true;
	await assert.rejects(
		f.service.run(payload, schedule),
		/terminal journal unavailable/,
	);
	const [key, fire] = [...f.storage.rows][0]!;
	const { effectReceipt, ...withoutReceipt } = fire;
	delete f.faults.failComplete;
	await f.storage.put(key, withoutReceipt);
	await assert.rejects(
		f.service.run(payload, schedule),
		/effect receipt missing/,
	);
	await f.storage.put(key, {
		...fire,
		effectReceipt: { ...effectReceipt, receiptHash: "b".repeat(64) },
	});
	await assert.rejects(
		f.service.run(payload, schedule),
		/completion receipt differs from effect journal/,
	);
	assert.equal(f.gate.completes, 0);
	await f.storage.put(key, fire);
	await f.service.run(payload, schedule);
	assert.equal(f.runs, 1);
	assert.equal(f.gate.completes, 1);
}

{
	const f = maintenance();
	const firePrefix = "tedix:pi:maintenance:fire:";
	const second = { ...schedule, time: schedule.time + 300 };
	f.faults.failRun = () => true;
	await assert.rejects(f.service.run(payload, schedule), /lost task/);
	await assert.rejects(f.service.run(payload, second), /lost task/);
	f.faults.failRun = (operation) =>
		operation.scheduledAt === schedule.time * 1000;
	await f.service.run(payload, { ...schedule, time: schedule.time + 600 });
	const fires = await f.storage.list<{ stage: string }>({ prefix: firePrefix });
	assert.deepEqual(
		[...fires.values()].map(({ stage }) => stage),
		["uncertain", "completed", "completed"],
		"the cursor advances past the repeatedly failing fire",
	);
	assert.equal(f.gate.completes, 2);
	assert.equal(f.gate.admits, 3);
}
{
	const f = maintenance();
	const digestPayload = { taskId: "isolate-brain-digest" as const };
	const first = {
		...schedule,
		payload: digestPayload,
		intervalSeconds: 14_400,
	};
	f.faults.interruptBeforeRun = true;
	await assert.rejects(
		f.service.run(digestPayload, first),
		/interrupted after admission/,
	);
	assert.equal(f.runs, 0);
	delete f.faults.interruptBeforeRun;

	await f.service.run(digestPayload, { ...first, time: first.time + 14_400 });
	assert.equal(
		f.gate.admits,
		2,
		"recovery reuses the originally admitted fire",
	);
	assert.equal(
		f.gate.completes,
		2,
		"both the recovered and current fires complete",
	);
}
{
	const { recordMaintenanceScheduleError } =
		await import("./runtime-diagnostics");
	const events: any[] = [];
	const warn = console.warn;
	console.warn = () => {};
	try {
		await recordMaintenanceScheduleError(
			{
				state: { tediId: "fixture", slug: "fixture" },
				ensureIdentity: async () => {},
				eventOutbox: {
					publish: async (event: any) => {
						events.push(event);
					},
				},
			} as any,
			{
				callback: schedule.callback,
				id: schedule.id,
				error: "retry budget exhausted",
			},
		);
	} finally {
		console.warn = warn;
	}
	assert.equal(events[0].kind, "runtime.health_changed");
	assert.equal(events[0].payload.error, "retry budget exhausted");
}
