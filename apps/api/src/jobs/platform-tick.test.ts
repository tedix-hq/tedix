import "@tedix/db/test/register-mocked-d1-client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import {
	dispatchDueAppTriggersTick,
	runAlwaysOnKeepalive,
	sweepOrphanRunsTick,
	TEDI_HEALTH_PROBE_TIMEOUT_MS,
} from "./platform-tick";

const fixtures = vi.hoisted(() => ({
	getAlwaysOnTedis: vi.fn(),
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
vi.mock("@tedix/db/queries/tedi-runtime-leases", () => ({
	getAlwaysOnTedis: fixtures.getAlwaysOnTedis,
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
	fixtures.getAlwaysOnTedis.mockReset();
	fixtures.sweepOrphanRuns.mockReset();
});

it("bounds concurrent fleet health probes and checks every tedi", async () => {
	const tedis = Array.from({ length: 13 }, (_, index) => ({
		slug: `fixture-${index}`,
	}));
	fixtures.getAlwaysOnTedis.mockResolvedValue(tedis);
	let active = 0;
	let peak = 0;
	const fetch = vi.fn(async () => {
		active += 1;
		peak = Math.max(peak, active);
		await Promise.resolve();
		active -= 1;
		return Response.json({ status: "ok" });
	});
	const waitUntil = vi.fn();
	await runAlwaysOnKeepalive(
		{ DB: {}, TEDI_SERVICE: { fetch } } as unknown as CloudflareEnv,
		{ waitUntil } as unknown as ExecutionContext,
	);

	expect(fetch).toHaveBeenCalledTimes(tedis.length);
	expect(peak).toBeLessThanOrEqual(6);
	expect(waitUntil).not.toHaveBeenCalled();
});

it("wakes a tedi whose probe never answers and still probes later batches", async () => {
	vi.useFakeTimers();
	try {
		const tedis = Array.from({ length: 13 }, (_, index) => ({
			slug: `fixture-${index}`,
		}));
		fixtures.getAlwaysOnTedis.mockResolvedValue(tedis);
		vi.spyOn(console, "log").mockImplementation(() => {});
		const wakes: string[] = [];
		const fetch = vi.fn(async (request: Request) => {
			const host = request.headers.get("X-Tedix-Host") ?? "";
			if (request.method === "POST") {
				wakes.push(host);
				return new Response(null, { status: 200 });
			}
			if (host.startsWith("fixture-0.")) return new Promise<Response>(() => {});
			return Response.json({ status: "ok" });
		});
		const waitUntil = vi.fn();
		const run = runAlwaysOnKeepalive(
			{ DB: {}, TEDI_SERVICE: { fetch } } as unknown as CloudflareEnv,
			{ waitUntil } as unknown as ExecutionContext,
		);
		await vi.advanceTimersByTimeAsync(TEDI_HEALTH_PROBE_TIMEOUT_MS);
		await run;
		await Promise.all(waitUntil.mock.calls.map(([promise]) => promise));

		expect(
			fetch.mock.calls.filter(([request]) => request.method === "GET"),
		).toHaveLength(tedis.length);
		expect(wakes).toHaveLength(1);
		expect(wakes[0]).toMatch(/^fixture-0\./);
	} finally {
		vi.useRealTimers();
	}
});

it("logs wake status and exception topology without the response or thrown text", async () => {
	fixtures.getAlwaysOnTedis.mockResolvedValue([{ slug: "cto" }]);
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	vi.spyOn(console, "log").mockImplementation(() => {});
	const waitUntil: Promise<unknown>[] = [];
	let wakeCount = 0;
	const env = {
		DB: {},
		TEDI_SERVICE: {
			fetch: vi.fn(async () => {
				wakeCount += 1;
				if (wakeCount === 1) return new Response(null, { status: 503 });
				if (wakeCount === 2) {
					return new Response("token=secret-in-response", { status: 502 });
				}
				throw new TypeError("token=secret-in-exception");
			}),
		},
	} as unknown as CloudflareEnv;
	const context = {
		waitUntil: (promise: Promise<unknown>) => waitUntil.push(promise),
	} as unknown as ExecutionContext;

	await runAlwaysOnKeepalive(env, context);
	await Promise.all(waitUntil);
	expect(warn).toHaveBeenCalledWith(
		"[Scheduled] alwaysOn-keepalive: wake cto → 502",
	);
	expect(JSON.stringify(warn.mock.calls)).not.toContain("secret-in-response");

	await runAlwaysOnKeepalive(env, context);
	await Promise.all(waitUntil);
	expect(warn).toHaveBeenCalledWith(
		"[Scheduled] alwaysOn-keepalive: wake cto failed",
		{ type: "TypeError" },
	);
	expect(JSON.stringify(warn.mock.calls)).not.toContain("secret-in-exception");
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
