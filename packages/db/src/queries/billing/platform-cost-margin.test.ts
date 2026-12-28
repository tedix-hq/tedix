import { describe, expect, it } from "vite-plus/test";
import type { DbQueryClient } from "../../query-client";
import { organizations } from "../../schema-pg/tables/access";
import {
	billingCloudflareDailyCosts,
	billingCreditConsumptions,
	billingPlanVersions as planVersions,
} from "../../schema-pg/tables/billing";
import { createMigratedPostgres } from "../../test/test-postgres";
import { getPlatformCostMargin } from "./platform-cost-margin";

const isCreditRead = (query: string) =>
	/^select /i.test(query) &&
	query.includes('from "billing_credit_consumptions"');

/** The Postgres store, capturing the credit-window read so its plan can be checked. */
async function postgresFixture() {
	let creditRead = { sql: "", params: [] as unknown[] };
	const pg = await createMigratedPostgres((sql, params) => {
		if (isCreditRead(sql)) creditRead = { sql, params };
	});
	return {
		db: pg.db as DbQueryClient,
		close: pg.close,
		async plan() {
			// Tiny tables always seq-scan; ask whether the index can drive the window.
			await pg.engine.exec("SET enable_seqscan = off");
			const rows = await pg.engine.query<{ "QUERY PLAN": string }>(
				`EXPLAIN ${creditRead.sql}`,
				creditRead.params,
			);
			return rows.rows.map((row) => row["QUERY PLAN"]).join("\n");
		},
	};
}

describe("platform cost margin", () => {
	it("values included and internal usage at list credit price, bounds dates, preserves unassigned cost, and never invents missing margins", async () => {
		const fixture = await postgresFixture();
		const { db } = fixture;
		try {
			await db.delete(planVersions);
			await db.insert(organizations).values([
				{ id: "customer", name: "Customer", slug: "customer" },
				{ id: "internal", name: "Internal", slug: "internal" },
			]);
			await db.insert(planVersions).values({
				id: "plan",
				planKey: "growth",
				version: 9001,
				status: "active",
				name: "Test",
				maxTedis: 1,
				maxCronJobsPerTedi: 1,
				maxIterationsPerTask: 1,
				effectiveAt: "2026-11-01",
				creditFx: {
					microUsdPerEur: 1_250_000,
					source: "https://example.test/fx",
					asOf: "2026-11-01",
				},
			});
			await db.insert(billingCreditConsumptions).values(
				(
					[
						[
							"meter:tool_runs:paid",
							"code_run",
							100,
							"2026-11-01T00:00:00.000Z",
							"customer",
						],
						[
							"wallet:internal",
							"code_run",
							50,
							"2026-11-30T23:59:59.999Z",
							"internal",
						],
						[
							"meter:storage:paid",
							"service",
							20,
							"2026-11-20T12:00:00.000Z",
							"customer",
						],
						["before", "ai", 999, "2026-10-31T23:59:59.999Z", "customer"],
						["after", "ai", 999, "2026-12-01T00:00:00.000Z", "customer"],
					] as const
				).map(([sourceRef, kind, credits, createdAt, organizationId]) => ({
					id: sourceRef,
					organizationId,
					kind,
					sourceRef,
					periodStart: "2026-11-01",
					periodEnd: "2026-12-01",
					credits,
					includedCredits: credits,
					topUpCredits: 0,
					paygCredits: 0,
					paygChargeMicros: 0,
					createdAt,
				})),
			);
			await db.insert(billingCloudflareDailyCosts).values(
				(
					[
						["Dynamic Workers", 625_000],
						["Unassigned product", 123_000],
					] as const
				).map(([service, costMicros]) => ({
					accountId: "test-account",
					service,
					day: "2026-11-10",
					costMicros,
					fetchedAt: "2026-11-11T00:00:00Z",
				})),
			);
			const window = { from: "2026-11-01", to: "2026-11-30" };
			const report = await getPlatformCostMargin(db, window);
			expect(
				report.meters.find((row) => row.meter === "tool_runs"),
			).toMatchObject({
				revenueCredits: 150,
				revenueEurMicros: 1_500_000,
				costEurMicros: 500_000,
				marginMicros: 1_000_000,
				marginBps: 6667,
			});
			expect(
				report.meters.find((row) => row.meter === "storage"),
			).toMatchObject({
				revenueCredits: 20,
				marginMicros: null,
			});
			expect(report.meters.find((row) => row.meter === "ai")).toMatchObject({
				revenueCredits: 0,
				marginMicros: null,
			});
			expect(report.unattributed).toEqual([
				{ service: "Unassigned product", costUsdMicros: 123_000 },
			]);
			expect(report.products).toHaveLength(2);
			await db.delete(planVersions);
			expect(
				(await getPlatformCostMargin(db, window)).meters.every(
					(row) => row.marginMicros === null,
				),
			).toBe(true);
			expect(await fixture.plan()).toMatch(
				/Index Scan using idx_billing_credit_consumption_created/,
			);
		} finally {
			await fixture.close();
		}
	});
});
