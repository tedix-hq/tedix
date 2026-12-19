import { DatabaseSync } from "node:sqlite";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "vite-plus/test";
import { coreTable } from "../../core-store/client";
import { createDbQueryClient, type DbQueryClient } from "../../query-client";
import { billingPlanVersions } from "../../schema/billing";
import {
	billingUsageCharges,
	billingUsagePeriods,
} from "../../schema/billing-usage";
import {
	type NewBillingGatewayReconciliationRow,
	billingGatewayReconciliations,
} from "../../schema/billing-gateway-reconciliations";
import { organizations } from "../../schema/organizations";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedPostgres } from "../../test/test-postgres";
import { schemaDdl } from "../../test/schema-ddl";
import {
	getGatewayLedgerCharges,
	getLatestGatewayReconciliation,
	replaceGatewayReconciliationDay,
	sumLedgerCostByProviderModel,
} from "./gateway-reconciliation";

async function openStore(
	store: "d1" | "postgres",
	onRoundTrip: (statements: number) => void,
) {
	if (store === "postgres") {
		const { db, close } = await createMigratedPostgres({
			onBatch: (statements) => onRoundTrip(statements.length),
		});
		await db
			.insert(coreTable(db, organizations))
			.values({ id: "org-1", name: "Org", slug: "org-1" });
		await db.insert(coreTable(db, billingPlanVersions)).values({
			id: "plan",
			planKey: "starter",
			version: 1,
			name: "Starter",
			maxTedis: 10,
			maxCronJobsPerTedi: 10,
			maxIterationsPerTask: 10,
			effectiveAt: "2026-11-01T00:00:00.000Z",
		});
		await db.insert(coreTable(db, billingUsagePeriods)).values({
			id: "period-1",
			organizationId: "org-1",
			planVersionId: "plan",
			periodStart: "2026-11-01T00:00:00.000Z",
			periodEnd: "2026-12-01T00:00:00.000Z",
		});
		return { db: db as DbQueryClient, close };
	}
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec("PRAGMA foreign_keys = OFF");
	for (const table of [billingUsageCharges, billingGatewayReconciliations])
		sqlite.exec(schemaDdl(table));
	return {
		db: createDbQueryClient(createD1Facade(sqlite)),
		close: () => sqlite.close(),
	};
}

let seq = 0;
function charge(
	patch: Partial<typeof billingUsageCharges.$inferInsert>,
): typeof billingUsageCharges.$inferInsert {
	seq++;
	return {
		id: `charge-${seq}`,
		organizationId: "org-1",
		usagePeriodId: "period-1",
		source: "operator",
		gatewayLogId: `log-${seq}`,
		provider: "azure-openai",
		model: "openai/gpt-6.1-sol",
		occurredAt: "2026-11-18T10:00:00.000Z",
		providerCostMicros: 1_000_000,
		metadata: { gatewayId: "test-llm-gateway" },
		...patch,
	} as typeof billingUsageCharges.$inferInsert;
}

function row(
	patch: Partial<NewBillingGatewayReconciliationRow>,
): NewBillingGatewayReconciliationRow {
	seq++;
	return {
		id: `rec-${seq}`,
		day: "2026-11-18",
		gatewayId: "test-llm-gateway",
		provider: "workers-ai",
		model: "",
		ledgerCostMicros: 0,
		gatewayCostMicros: 0,
		differenceMicros: 0,
		status: "matched",
		computedAt: "2026-11-19T02:00:00.000Z",
		...patch,
	};
}

for (const store of ["d1", "postgres"] as const)
	describe(`gateway reconciliation queries on ${store}`, () => {
		let db: DbQueryClient;
		let close: () => void | Promise<void>;
		let roundTrips: number[] = [];
		beforeAll(async () => {
			({ db, close } = await openStore(store, (n) => roundTrips.push(n)));
		}, 60_000);
		afterAll(() => close());
		beforeEach(async () => {
			await db.delete(coreTable(db, billingUsageCharges));
			await db.delete(coreTable(db, billingGatewayReconciliations));
			roundTrips = [];
		});

		it("matches zero-cost and delayed charges by log ID across chunks without crossing gateways", async () => {
			const charges = Array.from({ length: 55 }, (_, i) =>
				charge({
					gatewayLogId: `matched-${i}`,
					providerCostMicros: 0,
					occurredAt: "2026-11-19T01:00:00Z",
					inputTokens: 123,
					outputTokens: 4,
				}),
			);
			for (const value of [
				...charges,
				charge({ gatewayLogId: "other", metadata: { gatewayId: "other" } }),
			])
				await db.insert(coreTable(db, billingUsageCharges)).values(value);
			const rows = await getGatewayLedgerCharges(db, {
				gatewayId: "test-llm-gateway",
				gatewayLogIds: [
					...charges.map((c) => c.gatewayLogId!),
					"missing",
					"other",
				],
			});
			expect(rows).toHaveLength(55);
			expect(
				rows.every((r) => r.inputTokens === 123 && r.outputTokens === 4),
			).toBe(true);
			expect(
				await getGatewayLedgerCharges(db, {
					gatewayId: "test-llm-gateway",
					gatewayLogIds: [],
				}),
			).toEqual([]);
		});
		it("sums one day of ledger cost per provider and model for the gateway", async () => {
			for (const value of [
				charge({}),
				charge({ providerCostMicros: 2_500_000 }),
				charge({
					provider: "workers-ai",
					model: "@cf/moonshotai/kimi-k2.7-code",
				}),
				// Another gateway, the previous day, and the next day are excluded.
				charge({ metadata: { gatewayId: "default" } }),
				charge({ occurredAt: "2026-11-17T23:59:59.999Z" }),
				charge({ occurredAt: "2026-11-19T00:00:00.000Z" }),
				// No recorded gateway still counts, so it can surface as ledger-only.
				charge({ provider: "typesafe", model: "typesafe/jev", metadata: {} }),
			])
				await db.insert(coreTable(db, billingUsageCharges)).values(value);

			const rows = await sumLedgerCostByProviderModel(db, {
				gatewayId: "test-llm-gateway",
				sinceInclusive: "2026-11-18T00:00:00.000Z",
				untilExclusive: "2026-11-19T00:00:00.000Z",
			});

			expect(rows.sort((a, b) => a.provider.localeCompare(b.provider))).toEqual(
				[
					{
						provider: "azure-openai",
						model: "openai/gpt-6.1-sol",
						costMicros: 3_500_000,
						rowCount: 2,
					},
					{
						provider: "typesafe",
						model: "typesafe/jev",
						costMicros: 1_000_000,
						rowCount: 1,
					},
					{
						provider: "workers-ai",
						model: "@cf/moonshotai/kimi-k2.7-code",
						costMicros: 1_000_000,
						rowCount: 1,
					},
				],
			);
		});

		it("replaces a gateway-day and reads back only the latest day", async () => {
			await replaceGatewayReconciliationDay(db, {
				day: "2026-11-17",
				gatewayId: "test-llm-gateway",
				rows: [row({ day: "2026-11-17", status: "drift" })],
			});
			// More rows than one insert chunk, to exercise chunking.
			const models = Array.from({ length: 12 }, (_, i) =>
				row({ model: `@cf/model-${String(i).padStart(2, "0")}` }),
			);
			await replaceGatewayReconciliationDay(db, {
				day: "2026-11-18",
				gatewayId: "test-llm-gateway",
				rows: [row({ model: "@cf/stale" }), ...models],
			});
			// A re-run drops models that no longer appear and stores call coverage.
			const coverage = {
				missingCallCount: 69,
				missingCostMicros: 1100000,
				missingUnpricedCallCount: 1,
				tokenCheckedCallCount: 20,
				tokenMismatchCallCount: 2,
				tokenUnknownCallCount: 1,
				platformOverheadCallCount: 1800,
				platformOverheadCostMicros: 1070000,
			};
			roundTrips = [];
			await replaceGatewayReconciliationDay(db, {
				day: "2026-11-18",
				gatewayId: "test-llm-gateway",
				rows: [row({ coverage }), ...models],
			});
			// The delete and every insert chunk share one round trip.
			if (store === "postgres") expect(roundTrips).toEqual([3]);
			const latest = await getLatestGatewayReconciliation(db);
			expect(latest[0]?.coverage).toEqual(coverage);
			expect(latest).toHaveLength(13);
			expect(latest.every((r) => r.day === "2026-11-18")).toBe(true);
			expect(latest[0]?.model).toBe("");
			expect(latest.some((r) => r.model === "@cf/stale")).toBe(false);
		});

		it("rejects rows that belong to another day", async () => {
			await expect(
				replaceGatewayReconciliationDay(db, {
					day: "2026-11-18",
					gatewayId: "test-llm-gateway",
					rows: [row({ day: "2026-11-17" })],
				}),
			).rejects.toThrow("does not belong");
		});
	});
