import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import type { KernelTurnWorkInput } from "../rpc/routers/kernel/turn-work-contracts";
import { HomeRunSteering } from "./run-steering";

const { body, startKernelTurn, wakeStorage, readPersonalHomePage } = vi.hoisted(
	() => ({
		body: vi.fn(),
		startKernelTurn: vi.fn(),
		wakeStorage: {
			listPendingKernelWakes: vi.fn(),
			hasPendingKernelWake: vi.fn(),
			acknowledgeKernelWake: vi.fn(),
			getKernelRunForRecovery: vi.fn(),
		},
		readPersonalHomePage: vi.fn(),
	}),
);
const transitionRun = vi.hoisted(() => vi.fn());
const listKernelRuntimeEvents = vi.hoisted(() => vi.fn());
vi.mock("@cloudflare/ai-chat", () => ({
	AIChatAgent: class {
		async alarm() {}
	},
}));
vi.mock("agents", () => ({ isDurableObjectMemoryLimitReset: () => false }));
vi.mock("@tedix/db/queries/kernel-do-storage", () => wakeStorage);
vi.mock("@tedix/db/queries/kernel-run-reads", () => ({
	getKernelRuntimeRun: wakeStorage.getKernelRunForRecovery,
}));
vi.mock("@tedix/db/queries/kernel-run-updates", () => ({
	transitionKernelRuntimeRunStatus: transitionRun,
}));
vi.mock("@tedix/db/queries/kernel-runtime-events/reads", () => ({
	listKernelRuntimeEvents,
}));
vi.mock("./personal-home-pilot", () => ({ readPersonalHomePage }));
vi.mock("./kernel-lazy", () => ({
	loadHomeLiveEvents: async () => ({}),
	loadTurnWork: async () => ({ runKernelTurnWork: body }),
	loadKernelTurnDelegation: async () => ({
		buildKernelTurnWorkDeps: () => ({}),
		startKernelTurn,
	}),
}));

beforeEach(() => {
	vi.resetAllMocks();
	vi.useFakeTimers();
});
afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
});

function wake(id: string) {
	return {
		id,
		parentConversationId: "chat",
		childRunId: `child-${id}`,
		queuedAt: "2026-12-08T00:00:00.000Z",
	};
}

function wakeFixture(rows = [wake("wake-1")]) {
	const kv = new Map();
	const runs = new Map<
		string,
		{
			id: string;
			organizationId: string;
			conversationId: string;
			status: string;
			updatedAt: string;
			metadata: Record<string, unknown>;
		}
	>();
	const completed = new Set<string>();
	const acked = new Set<string>();
	wakeStorage.listPendingKernelWakes.mockImplementation(
		async (_db: unknown, { receipt }: { receipt?: { rowIds: string[] } }) =>
			rows.filter(
				(row) =>
					!acked.has(row.id) && (!receipt || receipt.rowIds.includes(row.id)),
			),
	);
	wakeStorage.getKernelRunForRecovery.mockImplementation(
		async (_db: unknown, { id }: { id: string }) => runs.get(id),
	);
	wakeStorage.acknowledgeKernelWake.mockImplementation(
		async (_db: unknown, { ids }: { ids: string[] }) => {
			for (const id of ids) acked.add(id);
		},
	);
	listKernelRuntimeEvents.mockImplementation(
		async (_db: unknown, { runId }: { runId: string }) =>
			completed.has(runId) ? [{ payload: { status: "completed" } }] : [],
	);
	readPersonalHomePage.mockImplementation(
		async (_ctx, _scope, _kind, _key, page) => page,
	);
	startKernelTurn.mockImplementation(async (_db, input) => {
		const runRowMetadata = { source: input.source };
		runs.set(input.runId, {
			id: input.runId,
			organizationId: input.organizationId,
			conversationId: input.conversationId,
			status: "running",
			updatedAt: new Date().toISOString(),
			metadata: runRowMetadata,
		});
		return {
			...input,
			runRowMetadata,
			runtimeMetadata: input.metadata,
			assistantMessageId: `${input.runId}:assistant`,
		};
	});
	transitionRun.mockImplementation(async (_db, { id, fromStatus, patch }) => {
		const run = runs.get(id);
		if (!run || run.status !== fromStatus) return false;
		Object.assign(run, patch);
		return true;
	});
	function finish(
		input: KernelTurnWorkInput,
		status: string,
		metadata?: Record<string, unknown>,
	) {
		const run = runs.get(input.runId)!;
		run.status = status;
		run.updatedAt = new Date().toISOString();
		if (metadata) run.metadata = { ...run.metadata, ...metadata };
		if (status === "completed") completed.add(input.runId);
		return { run };
	}
	return { activate: () => fixture(kv), acked, runs, finish };
}

describe("durable inbox wake receipts", () => {
	it("replays a failed wake through the personal pilot and fences out another run", async () => {
		const row = wake("wake-1");
		const w = wakeFixture([row]);
		const { fake, invoke } = await w.activate();
		body.mockImplementationOnce(async (_, input) => w.finish(input, "failed"));
		await fake.alarm();
		body.mockResolvedValueOnce({ run: { status: "completed" } });
		await invoke({
			conversationId: row.parentConversationId,
			runRowMetadata: { source: "kernel.inboxWakeAlarm" },
		});
		await fake.alarm();
		expect(w.acked.size).toBe(0);
		expect(startKernelTurn).toHaveBeenCalledTimes(1);

		readPersonalHomePage.mockClear();
		vi.setSystemTime(Date.now() + 30_000);
		body.mockImplementationOnce(async (_, input) =>
			w.finish(input, "completed"),
		);
		await fake.alarm();
		expect(readPersonalHomePage).toHaveBeenCalledWith(
			expect.anything(),
			{ organizationId: "fictional-org", conversationId: "chat" },
			"wakes",
			"chat",
			[row],
		);
		expect([...w.acked]).toEqual([row.id]);
	});

	it("keeps a wake pending while its direct parent stays open, then retries it alone", async () => {
		const [open, settled] = [wake("wake-1"), wake("wake-2")];
		const w = wakeFixture([open, settled]);
		body.mockImplementationOnce(async (_, input) =>
			w.finish(input, "completed", {
				kernelInboxWake: { heldChildRunIds: [open.childRunId] },
			}),
		);
		const { fake } = await w.activate();
		await fake.alarm();
		expect([...w.acked]).toEqual([settled.id]);

		await fake.alarm();
		expect(startKernelTurn).toHaveBeenCalledTimes(1);

		vi.setSystemTime(Date.now() + 30_000);
		body.mockImplementationOnce(async (_, input) =>
			w.finish(input, "completed"),
		);
		await fake.alarm();
		expect(startKernelTurn.mock.calls[1]?.[1].metadata).toMatchObject({
			kernelInboxRunIds: [open.childRunId],
		});
		expect([...w.acked].sort()).toEqual([open.id, settled.id]);
	});

	it("resumes the same saved turn after eviction and recovers a lost acknowledgement without a second summary", async () => {
		const w = wakeFixture();
		body.mockImplementationOnce(async (_, input) =>
			w.finish(input, "queued", {
				routeRetryAt: new Date(Date.now() + 20_000).toISOString(),
				redriveInput: input,
			}),
		);
		const initial = await w.activate();
		await initial.fake.alarm();
		await initial.fake.alarm();
		expect(body).toHaveBeenCalledTimes(1);
		const [runId] = w.runs.keys();

		vi.setSystemTime(Date.now() + 360_000);
		body.mockImplementationOnce(async (_, input) =>
			w.finish(input, "completed"),
		);
		wakeStorage.acknowledgeKernelWake.mockRejectedValueOnce(
			new Error("write interrupted"),
		);
		const retry = await w.activate();
		await retry.fake.alarm();
		expect(body.mock.calls[1]?.[1].runId).toBe(runId);
		expect(w.acked.size).toBe(0);
		const recovered = await w.activate();
		await recovered.fake.alarm();
		expect(body).toHaveBeenCalledTimes(2);
		expect(startKernelTurn).toHaveBeenCalledTimes(1);
		expect([...w.acked]).toEqual(["wake-1"]);
	});
});

async function fixture(kv = new Map()) {
	const { KernelDOv4 } = await import("./kernel-do");
	const pending: Promise<unknown>[] = [];
	const ensureReconciliationSchedule = vi.fn(async () => undefined);
	const end = vi.fn(async () => undefined);
	const storage = {
		get: kv.get.bind(kv),
		put: kv.set.bind(kv),
		delete: kv.delete.bind(kv),
	};
	const runSteering = new HomeRunSteering(storage);
	const fake = Object.assign(
		Object.create(KernelDOv4.prototype) as KernelDOv4,
		{
			env: { CORE_DATABASE_URL: "postgres://unused/tedix" },
			state: { organizationId: "fictional-org" },
			setState: vi.fn(),
			turnContext: async () => ({ db: {} }),
			processBlockedDescendantAlarm: vi.fn(),
			ensureStorageAlarm: vi.fn(),
			armTurnWatchdog: vi.fn(async () => "watchdog"),
			readPersistedHistoryCheckpoint: async () => null,
			readInventorySnapshot: async () => null,
			startTurnProgress: () => ({
				end,
				onProgress: vi.fn(),
				flush: vi.fn(),
				holdAfterSettle: vi.fn(),
			}),
			turnAbortControllers: new Map(),
			runSteering,
			ensureReconciliationSchedule,
			onTurnEnded: vi.fn(async () => undefined),
			cancelSchedule: vi.fn(async () => undefined),
			ctx: {
				waitUntil: (promise: Promise<unknown>) => pending.push(promise),
				storage: { kv: storage },
			},
		},
	);
	const input = {
		organizationId: "fictional-org",
		conversationId: "fictional-conversation",
		runId: "fictional-run",
		ingressWatchdogId: "existing-watchdog",
		runRowMetadata: {},
	};
	return {
		invoke: (overrides?: Partial<KernelTurnWorkInput>) =>
			fake.runPlannerStep({ ...input, ...overrides } as KernelTurnWorkInput),
		fake,
		ensureReconciliationSchedule,
		pending,
		end,
		input,
		runSteering,
	};
}

it.each(["completed", "failed", "canceled"])(
	"restores steering for a redrive and releases it after the run is %s",
	async (status) => {
		const kv = new Map<string, unknown>();
		const initial = await fixture(kv);
		const { runId, conversationId } = initial.input;
		const content = "Check the latest numbers";
		initial.runSteering.control({
			action: "enqueue",
			runId,
			sessionKey: conversationId,
			id: "follow-up",
			content,
			sentByPerson: true,
		});
		body.mockResolvedValueOnce({ run: { status: "queued" } });
		await initial.invoke();

		const retry = await fixture(kv);
		const inspect = {
			action: "inspect",
			runId,
			sessionKey: conversationId,
		} as const;
		body.mockImplementationOnce(async ({ readSteering }) => {
			expect(await readSteering()).toEqual([content]);
			return { run: { status } };
		});
		retry.end.mockImplementationOnce(async () => {
			expect(retry.runSteering.control(inspect)).toHaveLength(1);
		});
		await retry.invoke();
		expect(retry.runSteering.control(inspect)).toEqual([]);
	},
);

it("keeps the watchdog and original planner error when recovery scheduling fails", async () => {
	const failure = new Error("fictional planner failure");
	body.mockRejectedValueOnce(failure);
	const f = await fixture();
	f.ensureReconciliationSchedule.mockRejectedValueOnce(
		new Error("fictional private message", {
			cause: new TypeError("fictional private cause"),
		}),
	);
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

	await expect(f.invoke()).rejects.toBe(failure);
	// The scope's close waits out its grace period on the fake clock.
	await vi.runAllTimersAsync();
	await expect(Promise.all(f.pending)).resolves.toBeDefined();
	expect(f.end).toHaveBeenCalledTimes(1);
	expect(f.fake.cancelSchedule).not.toHaveBeenCalled();
	expect(f.fake.turnAbortControllers.size).toBe(0);
	expect(warn).toHaveBeenCalledExactlyOnceWith({
		component: "kernel",
		event: "after_turn_maintenance_failed",
		organizationId: f.input.organizationId,
		exception: { type: "Error", cause: { type: "TypeError" } },
	});
});
