import { fileURLToPath } from "node:url";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { createDbClient, type DbClient } from "../client";
import { coreTable } from "../core-store/client";
import { recordWalletUsageCharge } from "../queries/billing/settlement";
import { billingAccounts, billingPlanVersions } from "../schema/billing";
import {
	billingServiceCreditReservations,
	billingServiceRateCards,
} from "../schema/billing-service-credits";
import {
	billingUsageCharges,
	billingUsagePeriods,
} from "../schema/billing-usage";
import { organizations } from "../schema/organizations";
import { createD1Facade } from "./d1-facade";
import { createMigratedSqlite } from "./migrated-sqlite";
import { createPGliteFacade } from "./pglite-facade";

const now = "2026-07-01T00:00:00.000Z";
const periodEnd = "2026-08-01T00:00:00.000Z";

for (const store of ["d1", "postgres"] as const)
	describe(`billing receipt uniqueness on ${store}`, () => {
		let db: DbClient;
		let close: () => void | Promise<void>;
		beforeAll(async () => {
			if (store === "d1") {
				const sqlite = createMigratedSqlite();
				db = createDbClient(createD1Facade(sqlite));
				close = () => sqlite.close();
			} else {
				const fixture = await createPGliteFacade();
				db = fixture.db;
				close = fixture.close;
				for (const migration of readMigrationFiles({
					migrationsFolder: fileURLToPath(
						new URL("../../drizzle-pg", import.meta.url),
					),
				}))
					for (const ddl of migration.sql) await fixture.engine.exec(ddl);
			}
			await db.insert(coreTable(db, organizations)).values({
				id: "receipt-example",
				name: "Receipt Example",
				slug: "receipt-example",
			});
			await db.insert(coreTable(db, billingPlanVersions)).values({
				id: "receipt-plan",
				planKey: "growth",
				version: 9001,
				name: "Example",
				maxTedis: 1,
				maxCronJobsPerTedi: 1,
				maxIterationsPerTask: 1,
				effectiveAt: now,
			});
			await db.insert(coreTable(db, billingAccounts)).values({
				organizationId: "receipt-example",
				planVersionId: "receipt-plan",
				periodStart: now,
				periodEnd,
			});
			await db.insert(coreTable(db, billingUsagePeriods)).values({
				id: `receipt-example:${now}`,
				organizationId: "receipt-example",
				planVersionId: "receipt-plan",
				periodStart: now,
				periodEnd,
			});
			await db.insert(coreTable(db, billingServiceRateCards)).values({
				id: "receipt-rate",
				serviceKey: "web_search",
				operationKey: "search",
				version: 9001,
				provider: "example",
				providerEndpoint: "https://example.test/search",
				creditCost: 1,
				customerValueMicros: 1,
				providerCostCeilingMicros: 1,
				effectiveAt: now,
			});
		}, 60000);
		afterAll(async () => {
			await close?.();
		});

		it("replays a wallet gateway receipt with a new charge id only once", async () => {
			const input = {
				id: "wallet-first",
				organizationId: "receipt-example",
				holdId: "example-hold",
				gatewayLogId: "example-gateway-receipt",
				provider: "example",
				model: "example",
				source: "operator" as const,
				inputTokens: 2,
				outputTokens: 3,
				providerCostMicros: 5,
				credits: 1,
				periodStart: now,
				periodEnd,
				usageQuality: "gateway_reported" as const,
				providerCostQuality: "estimated" as const,
				meteringReady: false,
				occurredAt: now,
				now,
			};
			await recordWalletUsageCharge(db, input);
			await recordWalletUsageCharge(db, { ...input, id: "wallet-replay" });
			const rows = await db.select().from(coreTable(db, billingUsageCharges));
			expect(rows.map((row) => row.id)).toEqual(["wallet-first"]);
		});

		it("deduplicates provider charge receipts while allowing absent receipts", async () => {
			const charges = coreTable(db, billingUsageCharges);
			const input = {
				organizationId: "receipt-example",
				usagePeriodId: `receipt-example:${now}`,
				provider: "example",
				model: "example",
				source: "operator" as const,
				occurredAt: now,
			};
			await db.insert(charges).values({
				...input,
				id: "provider-first",
				providerUsageId: "example-provider-receipt",
			});
			expect(
				await db
					.insert(charges)
					.values({
						...input,
						id: "provider-replay",
						providerUsageId: "example-provider-receipt",
					})
					.onConflictDoNothing()
					.returning({ id: charges.id }),
			).toEqual([]);
			expect(
				await db
					.insert(charges)
					.values([
						{ ...input, id: "charge-null-one" },
						{ ...input, id: "charge-null-two" },
					])
					.returning({ id: charges.id }),
			).toHaveLength(2);
		});

		it("deduplicates service provider receipts across different reservation ids and allows nulls", async () => {
			const reservations = coreTable(db, billingServiceCreditReservations);
			const input = {
				organizationId: "receipt-example",
				planVersionId: "receipt-plan",
				rateCardId: "receipt-rate",
				serviceKey: "web_search" as const,
				operationKey: "search" as const,
				creditsReserved: 1,
				customerValueMicros: 1,
				providerCostCeilingMicros: 1,
				periodStart: now,
				periodEnd,
				expiresAt: periodEnd,
			};
			await db.insert(reservations).values({
				...input,
				id: "service-first",
				idempotencyKey: "service-first",
				providerUsageId: "example-service-receipt",
			});
			expect(
				await db
					.insert(reservations)
					.values({
						...input,
						id: "service-replay",
						idempotencyKey: "service-replay",
						providerUsageId: "example-service-receipt",
					})
					.onConflictDoNothing()
					.returning({ id: reservations.id }),
			).toEqual([]);
			expect(
				await db
					.insert(reservations)
					.values([
						{
							...input,
							id: "service-null-one",
							idempotencyKey: "service-null-one",
						},
						{
							...input,
							id: "service-null-two",
							idempotencyKey: "service-null-two",
						},
					])
					.returning({ id: reservations.id }),
			).toHaveLength(2);
		});
	});
