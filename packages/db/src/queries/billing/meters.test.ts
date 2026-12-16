import { fileURLToPath } from "node:url";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { createDbClient, type DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { organizations } from "../../schema/organizations";
import { tedis } from "../../schema/tedis";
import { runtimeSubmissions } from "../../schema/runtime-submissions";
import { tediArtifacts } from "../../schema/cognitive-runtime";
import { billingAccounts, billingPlanVersions } from "../../schema/billing";
import { billingProviderUsage } from "../../schema/billing-usage";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import { createPGliteFacade } from "../../test/pglite-facade";
import { getCreditPoolSnapshot } from "./credit-pool";
import {
	getOrgMeterRollup,
	getOrgMeterUsage,
	settleOrgBillingMeters,
} from "./meters";

const now = "2026-07-27T12:00:00.000Z";
const periodStart = "2026-07-01T00:00:00.000Z";
const periodEnd = "2026-08-01T00:00:00.000Z";

for (const store of ["d1", "postgres"] as const)
	describe(store, () => {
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
			await db
				.insert(coreTable(db, organizations))
				.values({ id: "org-meter", name: "Meter Org", slug: "meter-org" });
			await db.insert(coreTable(db, billingPlanVersions)).values({
				id: "plan-meter",
				planKey: "growth",
				version: 9002,
				status: "active",
				name: "Meter Plan",
				includedMonthlyCredits: 10000,
				maxTedis: 5,
				maxCronJobsPerTedi: 10,
				maxIterationsPerTask: 16,
				creditFx: {
					microUsdPerEur: 1000000,
					source: "https://example.test/fx",
					asOf: "2026-07-01",
				},
				metadata: {
					meters: {
						// Plan-set allowance and rate prove charges come from the
						// plan, not the defaults: 2 included, 2 credits each over.
						background_work: { includedPerAgent: 1, creditsPerUnit: 2 },
					},
				},
				effectiveAt: periodStart,
				createdAt: now,
			});
			await db.insert(coreTable(db, billingAccounts)).values({
				organizationId: "org-meter",
				planVersionId: "plan-meter",
				status: "active",
				billingMode: "stripe",
				periodStart,
				periodEnd,
				createdAt: now,
				updatedAt: now,
			});
			for (const slug of ["agent-one", "agent-two"])
				await db.insert(coreTable(db, tedis)).values({
					id: `tedi-${slug}`,
					organizationId: "org-meter",
					name: slug,
					slug,
				});
		}, 30000);
		afterAll(async () => {
			await close?.();
		});

		it("counts usage per meter and charges the plan's rate past the allowance", async () => {
			// Two live agents: 4,000 tool runs, 600 background starts and
			// 5 + 2 GB of storage are included.
			const usage = coreTable(db, billingProviderUsage);
			await db.insert(usage).values({
				id: "tool-row-1",
				organizationId: "org-meter",
				providerUsageId: "wallet:flush-1:g1:anonymous",
				provider: "cloudflare-dynamic-workers",
				model: "dynamic-worker",
				usageKind: "other",
				unit: "units",
				quantity: 2500,
				occurredAt: now,
				createdAt: now,
				metadata: {
					surface: "gateway_model_code",
					identity: "anonymous",
					runs: 3000,
				},
			});
			await db.insert(usage).values({
				id: "tool-row-2",
				organizationId: "org-meter",
				providerUsageId: "wallet:flush-1:g1:named",
				provider: "cloudflare-dynamic-workers",
				model: "dynamic-worker",
				usageKind: "other",
				unit: "units",
				quantity: 1700,
				occurredAt: now,
				createdAt: now,
				metadata: {
					surface: "gateway_model_code",
					identity: "named",
					runs: 3000,
				},
			});
			// Same flush group: the two identity rows count its 3,000 runs once.
			await db.insert(usage).values({
				id: "tool-row-3",
				organizationId: "org-meter",
				providerUsageId: "wallet:flush-2:g2:anonymous",
				provider: "cloudflare-dynamic-workers",
				model: "dynamic-worker",
				usageKind: "other",
				unit: "units",
				quantity: 500,
				occurredAt: now,
				createdAt: now,
				metadata: {
					surface: "gateway_model_code",
					identity: "anonymous",
					runs: 1500,
				},
			});

			const submissions = coreTable(db, runtimeSubmissions);
			for (const [i, kind] of (
				["skill_workflow", "workflow", "system", "home"] as const
			).entries())
				await db.insert(submissions).values({
					id: `submission-${i}`,
					organizationId: "org-meter",
					subjectKind: "tedi",
					subjectId: "tedi-agent-one",
					sourceKind: kind,
					createdAt: now,
					updatedAt: now,
				});
			// 3 automatic starts used ("home" does not count); the plan allows 2.

			const artifacts = coreTable(db, tediArtifacts);
			await db.insert(artifacts).values({
				id: "artifact-1",
				organizationId: "org-meter",
				tediId: "tedi-agent-one",
				kind: "document",
				name: "report",
				sizeBytes: 8_000_000_000, // 8 GB vs the 7 GB allowance
				createdAt: now,
			});

			const measured = await getOrgMeterUsage(db, {
				organizationId: "org-meter",
				periodStart,
				periodEnd,
			});
			expect(measured).toEqual({
				toolRuns: 4500,
				backgroundWorkStarts: 3,
				storageBytes: 8_000_000_000,
				activeAgents: 2,
			});

			// Tool runs: 500 over the 4,000 allowance at 0.1 credit = 50 credits.
			// Background work: 1 over the plan's allowance at its 2-credit rate.
			// Storage: 1 GB over the 7 GB allowance at 50 credits per GB-month.
			const settled = await settleOrgBillingMeters(db, {
				organizationId: "org-meter",
				now,
			});
			expect(settled.chargedCredits).toBe(102);
			const rollup = await getOrgMeterRollup(db, {
				organizationId: "org-meter",
				periodStart,
				periodEnd,
				planMetadata: {
					meters: {
						background_work: { includedPerAgent: 1, creditsPerUnit: 2 },
					},
				},
			});
			expect(
				Object.fromEntries(
					rollup.meters.map((meter) => [meter.id, meter.chargedCredits]),
				),
			).toEqual({ tool_runs: 50, background_work: 2, storage: 50 });
			const snapshot = await getCreditPoolSnapshot(db, {
				organizationId: "org-meter",
				now,
			});
			expect(snapshot?.usedCredits).toBe(102);
			expect(snapshot?.breakdown.toolRuns).toBe(50);
			expect(snapshot?.breakdown.services).toBe(52);

			// A repeated tick charges nothing more.
			expect(
				(
					await settleOrgBillingMeters(db, {
						organizationId: "org-meter",
						now,
					})
				).chargedCredits,
			).toBe(0);

			// 400 more tool runs grow the cumulative charge: 4,900 - 4,000 = 900
			// over → 90 credits owed, of which 50 already charged.
			await db.insert(usage).values({
				id: "tool-row-4",
				organizationId: "org-meter",
				providerUsageId: "wallet:flush-3:g3:anonymous",
				provider: "cloudflare-dynamic-workers",
				model: "dynamic-worker",
				usageKind: "other",
				unit: "units",
				quantity: 400,
				occurredAt: now,
				createdAt: now,
				metadata: {
					surface: "gateway_model_code",
					identity: "anonymous",
					runs: 400,
				},
			});
			const growth = await settleOrgBillingMeters(db, {
				organizationId: "org-meter",
				now,
			});
			expect(growth.chargedCredits).toBe(40);
		});
	});
