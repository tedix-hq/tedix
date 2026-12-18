import { createMigratedSqlite } from "../../test/migrated-sqlite";
import { organizations } from "../../schema/organizations";
import { describe, expect, it } from "vite-plus/test";
import { coreTable } from "../../core-store/client";
import { createDbQueryClient, type DbQueryClient } from "../../query-client";
import { billingPlanVersions } from "../../schema/billing";
import { billingCreditConsumptions } from "../../schema/billing-credits";
import { billingCloudflareDailyCosts } from "../../schema/billing-provider-costs";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedPGlite } from "../../test/pglite-facade";
import { getPlatformCostMargin } from "./platform-cost-margin";

const isCreditRead = (query: string) =>
	/^select /i.test(query) &&
	query.includes('from "billing_credit_consumptions"');

/** The credit-window read and a plan for it, so the index-driven window is checked on each store. */
async function storeFixture(store: "d1" | "postgres") {
	let creditRead = { sql: "", params: [] as unknown[] };
	if (store === "postgres") {
		const pg = await createMigratedPGlite();
		// Builder reads go straight to the engine, not through the batch hook.
		const query = pg.engine.query.bind(pg.engine);
		pg.engine.query = ((sql: string, params?: unknown[], options?: object) => {
			if (isCreditRead(sql)) creditRead = { sql, params: params ?? [] };
			return query(sql, params, options);
		}) as typeof pg.engine.query;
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
			indexed: /Index Scan using idx_billing_credit_consumption_created/,
		};
	}
	const sqlite = createMigratedSqlite();
	return {
		db: createDbQueryClient(
			createD1Facade(sqlite, {
				onPrepare(query) {
					if (isCreditRead(query)) creditRead = { sql: query, params: [] };
				},
			}),
		),
		close: () => sqlite.close(),
		async plan() {
			return sqlite
				.prepare(`EXPLAIN QUERY PLAN ${creditRead.sql}`)
				.all(...Array((creditRead.sql.match(/\?/g) ?? []).length).fill(null))
				.map((row) => String(row.detail))
				.join("\n");
		},
		indexed:
			/SEARCH billing_credit_consumptions USING INDEX idx_billing_credit_consumption_created \(created_at>\? AND created_at<\?\)/,
		dropIndex: () =>
			sqlite.exec("DROP INDEX idx_billing_credit_consumption_created"),
	};
}

describe("platform cost margin", () => {
	it.each(["d1", "postgres"] as const)(
		"values included and internal usage at list credit price, bounds dates, preserves unassigned cost, and never invents missing margins (%s)",
		async (store) => {
			const fixture = await storeFixture(store);
			const { db } = fixture;
			try {
				const planVersions = coreTable(db, billingPlanVersions);
				await db.delete(planVersions);
				await db.insert(coreTable(db, organizations)).values([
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
				await db.insert(coreTable(db, billingCreditConsumptions)).values(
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
				await db.insert(coreTable(db, billingCloudflareDailyCosts)).values(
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
				expect(await fixture.plan()).toMatch(fixture.indexed);
				if (fixture.dropIndex) {
					fixture.dropIndex();
					expect(await fixture.plan()).toContain(
						"SCAN billing_credit_consumptions",
					);
				}
			} finally {
				await fixture.close();
			}
		},
	);
});
