import { createCoreStore } from "@tedix/db/core-store/client";
import { withCoreStore } from "@tedix/db/core-store/scope";
import type { DbClient } from "@tedix/db/client";
import { listDueKernelRequestsWithHomeRuns } from "@tedix/db/queries/kernel-requests/scheduling";
import type { KernelRequestRow } from "@tedix/db/schema/kernel-requests";
import { expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../rpc/orpc";
import { reconcileHomeKernelRequest } from "./request-home-reconcile";
import { kernelReconcileRead } from "./request-reconcile-budget";
import { reconcileDueHomeKernelRequests } from "./request-reconcile-due";

vi.mock("@tedix/db/core-store/client", async (original) => ({
	...(await original<typeof import("@tedix/db/core-store/client")>()),
	createCoreStore: vi.fn(),
}));
vi.mock("./request-policy", () => ({
	readKernelRequestPolicy: vi.fn(async () => ({
		runBudgetMs: 60_000,
		probeTimeoutMs: 1_000,
		retryMs: 1_000,
		maxProbeAttempts: 3,
	})),
}));
vi.mock("./request-home-reconcile", () => ({
	reconcileHomeKernelRequest: vi.fn(),
}));
vi.mock("@tedix/db/queries/kernel-requests/scheduling", () => ({
	listDueKernelRequestsWithHomeRuns: vi.fn(async () => [{ request: row }]),
	rearmKernelRequestTimers: vi.fn(),
}));
vi.mock("@tedix/db/queries/kernel-requests/transitions", () => ({
	transitionKernelRequests: vi.fn(),
}));
vi.mock("@tedix/db/queries/kernel-requests/requests", () => ({
	getKernelRequest: vi.fn(async () => row),
}));

const row = {
	id: "request-1",
	organizationId: "org-1",
	ownerUserId: "user-1",
	sourceKind: "home",
	version: 1,
	nextAction: "restore_request_reader",
	nextDueAt: "2000-01-01T00:00:00.000Z",
	updatedAt: "2000-01-01T00:00:00.000Z",
	snapshot: { state: "verifying", checks: [{ kind: "home_response" }] },
} as unknown as KernelRequestRow;

it("keeps the Postgres pool open for a Home read that outlives the deferred stage", async () => {
	const events: string[] = [];
	let closed = false;
	vi.mocked(createCoreStore).mockResolvedValue({
		db: {} as DbClient,
		close: async () => {
			closed = true;
			events.push("close");
		},
	});
	const query = async (name: string) => {
		if (closed) throw new Error("Cannot use a pool after calling end");
		events.push(name);
		await new Promise((resolve) => setTimeout(resolve, 40));
	};
	// Like readKernelRunAssistantReply: log stores first, then kernel_runtime_events.
	vi.mocked(reconcileHomeKernelRequest).mockImplementation(async () => {
		await kernelReconcileRead(async () => {
			await query("log_stores");
			await query("kernel_runtime_events");
		});
		return row;
	});
	const scheduled: Promise<unknown>[] = [];

	vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
	try {
		const reconcile = withCoreStore(
			{ CORE_STORE: "postgres" },
			() =>
				reconcileDueHomeKernelRequests(
					{ db: {} } as BaseContext,
					"org-1",
					Date.now() + 20,
				),
			(promise) => scheduled.push(promise),
			0,
		);
		await vi.advanceTimersByTimeAsync(20);
		await reconcile;
		expect(events).toEqual(["log_stores"]);
		expect(closed).toBe(false);

		await vi.advanceTimersByTimeAsync(60);
		await Promise.all(scheduled);
		expect(events).toEqual(["log_stores", "kernel_runtime_events", "close"]);
	} finally {
		vi.useRealTimers();
	}
});

it("admits another due Home request when one of the two active reads completes", async () => {
	const requests = [
		row,
		{ ...row, id: "request-2" },
		{ ...row, id: "request-3" },
	];
	vi.mocked(listDueKernelRequestsWithHomeRuns).mockResolvedValueOnce(
		requests.map((request) => ({
			request,
			homeRun: null,
			work: null,
			attempt: null,
		})),
	);
	const started: string[] = [];
	const firstTwo = Promise.withResolvers<void>();
	const finishFirst = Promise.withResolvers<void>();
	const finishSecond = Promise.withResolvers<void>();
	const third = Promise.withResolvers<void>();
	vi.mocked(reconcileHomeKernelRequest).mockImplementation(
		async (_, current) => {
			started.push(current.id);
			if (current.id === row.id) await finishFirst.promise;
			if (current.id === "request-2") {
				firstTwo.resolve();
				await finishSecond.promise;
			}
			if (current.id === "request-3") third.resolve();
			return current;
		},
	);

	const reconcile = reconcileDueHomeKernelRequests(
		{ db: {} } as BaseContext,
		"org-1",
	);
	try {
		await firstTwo.promise;
		expect(started).toEqual(["request-1", "request-2"]);
		finishFirst.resolve();
		await third.promise;
		expect(started).toEqual(["request-1", "request-2", "request-3"]);
	} finally {
		finishFirst.resolve();
		finishSecond.resolve();
		await reconcile;
	}
});
