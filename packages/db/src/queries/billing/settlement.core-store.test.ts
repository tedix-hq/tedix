import { fileURLToPath } from "node:url";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { createDbClient, type DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { billingAccounts, billingPlanVersions } from "../../schema/billing";
import {
	billingCreditConsumptions,
	billingCreditUsageTotals,
} from "../../schema/billing-credits";
import {
	billingUsageCharges,
	billingUsageReservations,
} from "../../schema/billing-usage";
import { organizations } from "../../schema/organizations";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import { createPGliteFacade } from "../../test/pglite-facade";
import { settleBillingUsage } from "./settlement";

const now = "2026-07-27T12:00:00.000Z";
const PERIOD_START = "2026-07-01T00:00:00.000Z";
const PERIOD_END = "2026-08-01T00:00:00.000Z";
const PARITY_FX = {
	microUsdPerEur: 1_000_000,
	source: "https://example.test/fx",
	asOf: "2026-07-01",
};

for (const store of ["d1", "postgres"] as const)
	describe(`voice charge settlement on ${store}`, () => {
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
						new URL("../../../drizzle-pg", import.meta.url),
					),
				}))
					for (const ddl of migration.sql) await fixture.engine.exec(ddl);
			}
			await db.insert(coreTable(db, organizations)).values({
				id: "org",
				name: "Org",
				slug: "org",
			});
			await db.insert(coreTable(db, billingPlanVersions)).values({
				id: "plan",
				planKey: "growth",
				version: 9001,
				name: "Plan",
				includedMonthlyCredits: 100,
				creditFx: PARITY_FX,
				maxTedis: 1,
				maxCronJobsPerTedi: 1,
				maxIterationsPerTask: 1,
				effectiveAt: PERIOD_START,
			});
			await db.insert(coreTable(db, billingAccounts)).values({
				organizationId: "org",
				planVersionId: "plan",
				status: "active",
				periodStart: PERIOD_START,
				periodEnd: PERIOD_END,
			});
			await db.insert(coreTable(db, billingUsageReservations)).values({
				id: "voice-res",
				organizationId: "org",
				planVersionId: "plan",
				source: "kernel",
				provider: "azure-openai",
				model: "voice-stt",
				estimatedInputTokens: 60,
				credits: 2,
				periodStart: PERIOD_START,
				periodEnd: PERIOD_END,
				idempotencyKey: "voice:voice-res",
				expiresAt: "2026-07-27T12:10:00.000Z",
			});
		}, 60000);
		afterAll(async () => {
			await close?.();
		});

		// Voice settles by providerUsageId only; its optional gateway log id is
		// always absent, so the dedupe guard binds SQL NULL.
		const settle = (id: string) =>
			settleBillingUsage(db, {
				stripeEnvironment: "test",
				id,
				organizationId: "org",
				reservationId: "voice-res",
				providerUsageId: "voice:voice-res",
				provider: "azure-openai",
				model: "voice-stt",
				source: "kernel",
				inputTokens: 0,
				outputTokens: 0,
				providerCostMicros: 10_000,
				usageQuality: "provider_reported",
				providerCostQuality: "estimated",
				meteringReady: true,
				rateCardVersion: "rate-1",
				occurredAt: now,
				metadata: {
					usageKind: "voice_stt",
					unit: "seconds",
					quantity: 10,
					measured: true,
					deploymentScope: '["azure-openai","test"]',
				},
				now,
			});

		it("settles a providerUsageId charge and replays it once", async () => {
			const charge = await settle("voice-charge");
			expect(charge).toMatchObject({
				id: "voice-charge",
				reservationId: "voice-res",
				providerUsageId: "voice:voice-res",
				gatewayLogId: null,
				credits: 2,
			});
			const reservations = await db
				.select()
				.from(coreTable(db, billingUsageReservations));
			expect(reservations.map((row) => row.status)).toEqual(["settled"]);
			const totals = await db
				.select()
				.from(coreTable(db, billingCreditUsageTotals));
			expect(
				totals.find(
					(row) =>
						row.subjectKind === "organization" &&
						row.subjectKey === "organization",
				),
			).toMatchObject({ aiCredits: 2 });
			const consumptions = await db
				.select()
				.from(coreTable(db, billingCreditConsumptions));
			expect(consumptions).toHaveLength(1);
			expect(consumptions[0]).toMatchObject({
				sourceRef: "voice-charge",
				credits: 2,
			});
			// A replayed settlement returns the recorded charge and draws nothing
			// a second time.
			expect(await settle("voice-charge")).toMatchObject({
				id: "voice-charge",
			});
			expect(
				await db
					.select({ id: billingUsageCharges.id })
					.from(coreTable(db, billingUsageCharges)),
			).toEqual([{ id: "voice-charge" }]);
			expect(
				await db.select().from(coreTable(db, billingCreditConsumptions)),
			).toHaveLength(1);
		});
	});
