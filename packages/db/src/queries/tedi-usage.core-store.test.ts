import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { DbClient } from "../client";
import { createMigratedPostgres } from "../test/test-postgres";
import { getCallCosts, insertCallCosts } from "./tedi-usage";
import { getDailySpendRate } from "./tedi-usage-spend";

// Postgres-only shapes: the store's extra `sequence` column and boolean sums.
describe("tedi call cost reads on Postgres", () => {
	let db: DbClient;
	let close: () => unknown;
	beforeAll(async () => {
		const fixture = await createMigratedPostgres();
		await fixture.engine.exec("SET session_replication_role = replica");
		db = fixture.db;
		close = fixture.close;
		await insertCallCosts(db, [
			{
				id: "call",
				tediId: "tedi",
				orgId: "org-example",
				gatewayLogId: "log",
				gatewayId: "gateway",
				snapshotAt: new Date().toISOString(),
				model: "fictional-model",
				totalTokens: 100,
				estimatedCostUsd: 0.5,
				costBasis: "gateway_reported",
				dataQuality: "ok",
			},
		]);
	});
	afterAll(() => close());

	it("lists a tedi's calls through the effective cost relation", async () => {
		const [call] = await getCallCosts(db, "tedi", { from: "2026-01-01" });
		expect(call).toMatchObject({
			id: "call",
			totalTokens: 100,
			providerCostEvidence: null,
			sourceRetired: false,
		});
	});

	it("counts reviewed estimates without summing a boolean", async () => {
		const rate = await getDailySpendRate(db, "tedi", 1);
		expect(rate.daily_calls).toBe(1);
		expect(rate.daily_usd).toBe(0.5);
	});
});
