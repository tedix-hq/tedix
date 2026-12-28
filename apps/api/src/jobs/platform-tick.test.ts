import "@tedix/db/test/register-mocked-d1-client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import {
	dispatchDueAppTriggersTick,
	sweepOrphanRunsTick,
} from "./platform-tick";

const fixtures = vi.hoisted(() => ({
	sweepOrphanRuns: vi.fn(),
	dispatchDueAppTriggers: vi.fn(),
	dispatchConnectionEvents: vi.fn(),
}));

vi.mock("@tedix/db/client", () => ({ createDbClient: () => ({}) }));
vi.mock("./orphan-workflow-cleanup", () => ({
	cleanupOrphanWorkflows: async () => ({
		cleanupChecked: 0,
		cleanupConfirmed: 0,
		cleanupPending: 0,
		cleanupSkipped: 0,
	}),
}));
vi.mock("../rpc/routers/cognitive-runtime/orphan-runs", () => ({
	sweepOrphanRuns: fixtures.sweepOrphanRuns,
}));
vi.mock("../rpc/routers/kernel/run-store", () => ({
	propagateSweptChildFailureToHomeRun: vi.fn(),
}));

vi.mock("../services/os-app-trigger-dispatch", () => ({
	dispatchDueAppTriggers: fixtures.dispatchDueAppTriggers,
}));
vi.mock("../services/os-connection-events", () => ({
	dispatchConnectionEvents: fixtures.dispatchConnectionEvents,
}));

afterEach(() => {
	vi.restoreAllMocks();
	fixtures.sweepOrphanRuns.mockReset();
});

it("retains orphan sweep counts without logging returned error strings", async () => {
	fixtures.sweepOrphanRuns.mockResolvedValue({
		swept: 0,
		skipped: 1,
		errors: ["SQL token=secret-from-sweep"],
		propagatedRunIds: [],
		sweptRunIds: [],
	});
	const log = vi.spyOn(console, "log").mockImplementation(() => {});
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

	const result = await sweepOrphanRunsTick({ DB: {} } as CloudflareEnv);

	expect(result).toEqual({
		swept: 0,
		skipped: 1,
		errors: 1,
		cleanupChecked: 0,
		cleanupConfirmed: 0,
		cleanupPending: 0,
		cleanupSkipped: 0,
	});
	expect(JSON.stringify(log.mock.calls)).toContain("errors=1");
	expect(JSON.stringify([log.mock.calls, warn.mock.calls])).not.toContain(
		"secret-from-sweep",
	);
});

it("logs app trigger counts and the connection event error when connection dispatch throws", async () => {
	const counts = { apps: 2, ran: 1, duplicate: 0, failed: 0 };
	fixtures.dispatchDueAppTriggers.mockResolvedValue(counts);
	const failure = new Error("fixture connection failure");
	fixtures.dispatchConnectionEvents.mockRejectedValue(failure);
	const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
	const error = vi.spyOn(console, "error").mockImplementation(() => undefined);

	await expect(
		dispatchDueAppTriggersTick(
			{} as CloudflareEnv,
			{
				scheduledTime: Date.UTC(2026, 0, 1),
			} as ScheduledController,
		),
	).rejects.toBe(failure);

	expect(error).toHaveBeenCalledWith(
		"[Scheduled] connection event dispatch failed",
		{ type: "Error" },
	);
	expect(log).toHaveBeenCalledWith(
		"[Scheduled] app triggers",
		JSON.stringify({ ...counts, connectionEventsFailed: 1 }),
	);
});
