import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const listUnpricedExpiredAttempts = vi.fn();
const recordExpiredAttemptCost = vi.fn();
const attemptRunnerMetrics = vi.fn();

vi.mock("@tedix/db/core-store/scope", () => ({
	coreQueryDb: () => ({ kind: "db" }),
}));
vi.mock("@tedix/db/queries/work-items/expired-attempt-cost", () => ({
	listUnpricedExpiredAttempts: (...args: unknown[]) =>
		listUnpricedExpiredAttempts(...args),
	recordExpiredAttemptCost: (...args: unknown[]) =>
		recordExpiredAttemptCost(...args),
}));
vi.mock("../rpc/context", () => ({ createContext: () => ({}) }));
vi.mock("../services/attempt-runner-metrics", () => ({
	attemptRunnerMetrics: (...args: unknown[]) => attemptRunnerMetrics(...args),
}));

import { priceExpiredAttempts } from "./expired-attempt-cost";

const env = {} as CloudflareEnv;
const scheduledTime = Date.parse("2026-12-16T12:00:00.000Z");

beforeEach(() => {
	listUnpricedExpiredAttempts.mockReset();
	recordExpiredAttemptCost.mockReset();
	attemptRunnerMetrics.mockReset();
	vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("priceExpiredAttempts", () => {
	it("prices later rows when the first row throws, and marks the failing row tried", async () => {
		const stored = new Map<string, string>();
		const rows = [
			{ id: "bad", orgId: "org-a", metadata: { marker: "bad" } },
			{ id: "good-1", orgId: "org-a", metadata: { marker: "good-1" } },
			{ id: "good-2", orgId: "org-b", metadata: { marker: "good-2" } },
		];
		// Mirrors the real list: ordered, and skips rows that already carry a costBasis.
		listUnpricedExpiredAttempts.mockImplementation(async () =>
			rows.filter((row) => !stored.has(row.id)),
		);
		recordExpiredAttemptCost.mockImplementation(
			async (
				_db: unknown,
				params: { attemptId: string; costBasis: string },
			) => {
				stored.set(params.attemptId, params.costBasis);
			},
		);
		attemptRunnerMetrics.mockImplementation(
			async (
				_context: unknown,
				_session: unknown,
				metadata: { marker: string },
			) => {
				if (metadata.marker === "bad") throw new Error("rate lookup failed");
				return {
					costBasis: "metered_rate",
					estimatedCostUsd: 0.5,
					rateVersionIds: ["rate-1"],
					costTypeSegments: null,
				};
			},
		);

		expect(await priceExpiredAttempts(env, scheduledTime)).toEqual({
			observed: 3,
			priced: 2,
		});
		expect(stored.get("bad")).toBe("unknown");
		expect(stored.get("good-1")).toBe("metered_rate");
		expect(stored.get("good-2")).toBe("metered_rate");
		expect(recordExpiredAttemptCost).toHaveBeenCalledWith(
			{ kind: "db" },
			expect.objectContaining({
				attemptId: "bad",
				costBasis: "unknown",
				estimatedCostUsd: null,
				rateVersionIds: [],
			}),
		);

		// Next tick: the failing row is no longer selected.
		attemptRunnerMetrics.mockClear();
		expect(await priceExpiredAttempts(env, scheduledTime + 60_000)).toEqual({
			observed: 0,
			priced: 0,
		});
		expect(attemptRunnerMetrics).not.toHaveBeenCalled();
	});
});
