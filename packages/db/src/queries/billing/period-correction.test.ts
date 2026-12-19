import { DatabaseSync } from "node:sqlite";
import { createDbClient, type DbClient } from "@tedix/db/client";
import { coreTable } from "@tedix/db/core-store/client";
import {
	billingAccounts,
	billingPlanVersions,
	billingUsageReservations,
	organizations,
} from "@tedix/db/schema";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedPostgres } from "@tedix/db/test/test-postgres";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import {
	correctBillingAccountPeriod,
	rollBillingPeriods,
} from "./billing-periods";

const NOW = "2026-09-15T12:00:00.000Z";

async function seed(
	db: DbClient,
	periodStart: string,
	periodEnd: string,
	reservations: {
		input: number;
		output: number;
		chargeMicros: number;
	}[],
) {
	await db
		.insert(coreTable(db, organizations))
		.values({ id: "org-1", name: "Org", slug: "org" });
	await db.insert(coreTable(db, billingPlanVersions)).values({
		id: "plan-1",
		planKey: "business",
		version: 3,
		status: "active",
		name: "Business",
		includedMonthlyCredits: 40000,
		maxTedis: 5,
		maxCronJobsPerTedi: 5,
		maxIterationsPerTask: 50,
		effectiveAt: "2026-01-01T00:00:00.000Z",
		createdAt: "2026-01-01T00:00:00.000Z",
	});
	await db.insert(coreTable(db, billingAccounts)).values({
		organizationId: "org-1",
		planVersionId: "plan-1",
		status: "active",
		billingMode: "internal",
		periodStart,
		periodEnd,
		entitlementVersion: 7,
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
	});
	if (reservations.length)
		await db.insert(coreTable(db, billingUsageReservations)).values(
			reservations.map((r, index) => ({
				id: `res-${index}`,
				organizationId: "org-1",
				planVersionId: "plan-1",
				status: "settled" as const,
				source: "operator" as const,
				provider: "azure-openai",
				model: "gpt-5.6-terra",
				estimatedInputTokens: r.input,
				estimatedOutputTokens: r.output,
				estimatedChargeMicros: r.chargeMicros,
				periodStart,
				periodEnd,
				idempotencyKey: `key-${index}`,
				expiresAt: "2027-01-01T00:00:00.000Z",
				createdAt: "2026-09-01T00:00:00.000Z",
				updatedAt: "2026-09-01T00:00:00.000Z",
			})),
		);
	return db;
}

for (const store of ["d1", "postgres"] as const)
	describe(store, () => {
		let setup: (
			periodStart: string,
			periodEnd: string,
			reservations?: { input: number; output: number; chargeMicros: number }[],
		) => Promise<DbClient>;
		let close: () => Promise<void> = async () => {};
		beforeAll(async () => {
			if (store === "d1") {
				setup = (periodStart, periodEnd, reservations = []) => {
					const sqlite = new DatabaseSync(":memory:");
					sqlite.exec("PRAGMA foreign_keys = OFF;");
					sqlite.exec(
						schemaDdl(
							organizations,
							billingPlanVersions,
							billingAccounts,
							billingUsageReservations,
						),
					);
					return seed(
						createDbClient(createD1Facade(sqlite)),
						periodStart,
						periodEnd,
						reservations,
					);
				};
				return;
			}
			const pg = await createMigratedPostgres();
			close = pg.close;
			setup = async (periodStart, periodEnd, reservations = []) => {
				await pg.engine.exec(`
				DELETE FROM billing_usage_reservations;
				DELETE FROM billing_accounts;
				DELETE FROM billing_plan_versions;
				DELETE FROM organizations;
			`);
				return seed(pg.db, periodStart, periodEnd, reservations);
			};
		}, 60000);
		afterAll(() => close());

		describe("correctBillingAccountPeriod", () => {
			it("puts a year-long window back onto a month", async () => {
				// One monthly allowance stretched over a year, which rollBillingPeriods
				// could not reach until 2027.
				const db = await setup(
					"2026-08-29T00:00:00.000Z",
					"2027-08-29T08:36:00.000Z",
				);
				const updated = await correctBillingAccountPeriod(db, {
					organizationId: "org-1",
					periodStart: "2026-08-29T00:00:00.000Z",
					periodEnd: "2026-09-29T00:00:00.000Z",
					now: NOW,
					reason: "Annual window carried a monthly allowance",
				});
				if (!updated) throw new Error("expected a corrected account");
				expect(updated.periodEnd).toBe("2026-09-29T00:00:00.000Z");
				// The version bump is what makes downstream entitlement caches re-read,
				// and what fences a concurrent write. Seeded at 7, so it must be 8.
				expect(updated.entitlementVersion).toBe(8);
				const correction = (
					updated.metadata as { lastPeriodCorrection?: { reason?: string } }
				).lastPeriodCorrection;
				expect(correction?.reason).toBe(
					"Annual window carried a monthly allowance",
				);
			});

			it("refuses to re-open a window that usage was already metered against", async () => {
				const db = await setup(
					"2026-08-29T00:00:00.000Z",
					"2027-08-29T00:00:00.000Z",
				);
				await expect(
					correctBillingAccountPeriod(db, {
						organizationId: "org-1",
						periodStart: "2026-07-01T00:00:00.000Z",
						periodEnd: "2026-08-01T00:00:00.000Z",
						now: NOW,
						reason: "backdate",
					}),
				).rejects.toThrow(/may not move periodStart earlier/);
			});

			it("records the allowance usage the reset detaches", async () => {
				// The reset is the point of a correction, but it must be reconstructable:
				// 3.88M of metered usage vanished from the allowance with nothing
				// written down until this.
				const db = await setup(
					"2026-08-29T00:00:00.000Z",
					"2027-08-29T00:00:00.000Z",
					[
						// Two settled turns against the window about to be replaced.
						{ input: 3_653_877, output: 230_490, chargeMicros: 139_250_000 },
						{ input: 1_000, output: 500, chargeMicros: 75_000 },
					],
				);
				const updated = await correctBillingAccountPeriod(db, {
					organizationId: "org-1",
					periodStart: "2026-08-29T00:00:00.000Z",
					periodEnd: "2026-09-29T00:00:00.000Z",
					now: NOW,
					reason: "Annual window carried a monthly allowance",
				});
				if (!updated) throw new Error("expected a corrected account");
				const reset = (
					updated.metadata as {
						lastPeriodCorrection?: {
							allowanceReset?: {
								orphanedTokens: number;
								orphanedChargeMicros: number;
							};
						};
					}
				).lastPeriodCorrection?.allowanceReset;
				// 3,653,877 in + 230,490 out = 3,884,367 tokens
				// detached from the allowance, plus the smaller turn.
				expect(reset).toEqual({
					orphanedTokens: 3_885_867,
					orphanedChargeMicros: 139_325_000,
				});
			});

			it("refuses an inverted window and an unexplained correction", async () => {
				const db = await setup(
					"2026-08-29T00:00:00.000Z",
					"2027-08-29T00:00:00.000Z",
				);
				await expect(
					correctBillingAccountPeriod(db, {
						organizationId: "org-1",
						periodStart: "2026-10-01T00:00:00.000Z",
						periodEnd: "2026-09-01T00:00:00.000Z",
						now: NOW,
						reason: "inverted",
					}),
				).rejects.toThrow(/must end after it starts/);
				await expect(
					correctBillingAccountPeriod(db, {
						organizationId: "org-1",
						periodStart: "2026-08-29T00:00:00.000Z",
						periodEnd: "2026-09-29T00:00:00.000Z",
						now: NOW,
						reason: "   ",
					}),
				).rejects.toThrow(/must record a reason/);
			});
		});

		describe("rollBillingPeriods", () => {
			it("clamps a month-end period to the next month's last day without drifting", async () => {
				const db = await setup(
					"2026-12-31T00:00:00.000Z",
					"2027-01-31T00:00:00.000Z",
				);
				const periodEnd = async () =>
					(await db.query.billingAccounts.findFirst())?.periodEnd;

				expect(
					await rollBillingPeriods(db, "2027-01-31T00:00:01.000Z"),
				).toEqual({
					renewed: 1,
					suspendedTrials: 0,
				});
				expect(await periodEnd()).toBe("2027-02-28T00:00:00.000Z");

				await rollBillingPeriods(db, "2027-02-28T00:00:01.000Z");
				expect(await periodEnd()).toBe("2027-03-31T00:00:00.000Z");
			});
		});
	});
