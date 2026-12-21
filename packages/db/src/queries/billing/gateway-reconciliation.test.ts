import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "vite-plus/test";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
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
import { createMigratedPostgres } from "../../test/test-postgres";
import {
	getGatewayLedgerCharges,
	getLatestGatewayReconciliation,
	replaceGatewayReconciliationDay,
	sumLedgerCostByProviderModel,
} from "./gateway-reconciliation";

async function openStore() {
	const { db, close } = await createMigratedPostgres();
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

describe("gateway reconciliation queries", () => {
	let db: DbQueryClient;
	let close: () => void | Promise<void>;
	beforeAll(async () => {
		({ db, close } = await openStore());
	}, 60_000);
	afterAll(() => close());
	beforeEach(async () => {
		await db.delete(coreTable(db, billingUsageCharges));
		await db.delete(coreTable(db, billingGatewayReconciliations));
	});

	it("matches delayed zero-cost charges by log ID without crossing gateways", async () => {
		await db.insert(coreTable(db, billingUsageCharges)).values([
			charge({
				gatewayLogId: "matched",
				providerCostMicros: 0,
				occurredAt: "2026-11-19T01:00:00Z",
				inputTokens: 123,
				outputTokens: 4,
			}),
			charge({ gatewayLogId: "unrequested" }),
			charge({ gatewayLogId: "other", metadata: { gatewayId: "other" } }),
		]);
		const rows = await getGatewayLedgerCharges(db, {
			gatewayId: "test-llm-gateway",
			gatewayLogIds: ["missing", "matched", "other"],
		});
		expect(rows).toEqual([
			{ gatewayLogId: "matched", inputTokens: 123, outputTokens: 4 },
		]);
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

		expect(rows.sort((a, b) => a.provider.localeCompare(b.provider))).toEqual([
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
		]);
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
			rows: [row({ model: "@cf/stale" })],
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
		const replacement = {
			day: "2026-11-18",
			gatewayId: "test-llm-gateway",
			rows: [row({ coverage }), ...models],
		};
		await replaceGatewayReconciliationDay(db, replacement);
		const latest = await getLatestGatewayReconciliation(db);
		expect(latest[0]?.coverage).toEqual(coverage);
		expect(latest.map(({ day, model }) => ({ day, model }))).toEqual(
			replacement.rows.map(({ day, model }) => ({ day, model })),
		);

		// A duplicate at the end must roll back the delete and earlier inserts.
		const duplicate = row({ model: "duplicate" });
		await expect(
			replaceGatewayReconciliationDay(db, {
				...replacement,
				rows: [duplicate, ...models, duplicate],
			}),
		).rejects.toThrow();
		expect(await getLatestGatewayReconciliation(db)).toEqual(latest);
	});

	it("rejects rows that belong to another day", async () => {
		await expect(
			replaceGatewayReconciliationDay(db, {
				day: "2026-11-18",
				gatewayId: "test-llm-gateway",
				rows: [row({ day: "2026-11-17" })],
			}),
		).rejects.toThrow();
	});
});
