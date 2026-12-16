import { createMigratedSqlite } from "../../test/migrated-sqlite";
import { organizations } from "../../schema/organizations";
import { expect, it } from "vite-plus/test";
import { createDbQueryClient } from "../../query-client";
import { billingPlanVersions } from "../../schema/billing";
import { billingCreditConsumptions } from "../../schema/billing-credits";
import { billingCloudflareDailyCosts } from "../../schema/billing-provider-costs";
import { createD1Facade } from "../../test/d1-facade";
import { getPlatformCostMargin } from "./platform-cost-margin";

it("values included and internal usage at list credit price, bounds dates, preserves unassigned cost, and never invents missing margins", async () => {
	const sqlite = createMigratedSqlite();
	try {
		let creditSql = "";
		const db = createDbQueryClient(
			createD1Facade(sqlite, {
				onPrepare(query) {
					if (
						/^select /i.test(query) &&
						query.includes('from "billing_credit_consumptions"')
					)
						creditSql = query;
				},
			}),
		);
		await db.delete(billingPlanVersions);
		await db.insert(organizations).values([
			{ id: "customer", name: "Customer", slug: "customer" },
			{ id: "internal", name: "Internal", slug: "internal" },
		]);
		await db.insert(billingPlanVersions).values({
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
		for (const [sourceRef, kind, credits, createdAt, organizationId] of [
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
		] as const)
			await db.insert(billingCreditConsumptions).values({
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
			});
		for (const [service, costMicros] of [
			["Dynamic Workers", 625_000],
			["Unassigned product", 123_000],
		] as const)
			await db.insert(billingCloudflareDailyCosts).values({
				accountId: "test-account",
				service,
				day: "2026-11-10",
				costMicros,
				fetchedAt: "2026-11-11T00:00:00Z",
			});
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
		expect(report.meters.find((row) => row.meter === "storage")).toMatchObject({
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
		await db.delete(billingPlanVersions);
		expect(
			(await getPlatformCostMargin(db, window)).meters.every(
				(row) => row.marginMicros === null,
			),
		).toBe(true);
		const plan = () =>
			sqlite
				.prepare(`EXPLAIN QUERY PLAN ${creditSql}`)
				.all(...Array((creditSql.match(/\?/g) ?? []).length).fill(null))
				.map((row) => String(row.detail))
				.join("\n");
		expect(plan()).toMatch(
			/SEARCH billing_credit_consumptions USING INDEX idx_billing_credit_consumption_created \(created_at>\? AND created_at<\?\)/,
		);
		sqlite.exec("DROP INDEX idx_billing_credit_consumption_created");
		expect(plan()).toContain("SCAN billing_credit_consumptions");
	} finally {
		sqlite.close();
	}
});
