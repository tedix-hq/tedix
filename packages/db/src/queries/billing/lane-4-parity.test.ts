import { fileURLToPath } from "node:url";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { eq, sql } from "drizzle-orm";
import { ProviderExecutionOriginSchema } from "@tedix/api-contract/schemas/provider-execution";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { coreTable } from "../../core-store/client";
import { createDbClient, type DbClient } from "../../client";
import type { DbQueryClient } from "../../query-client";
import { createDbQueryClient } from "../../query-client";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import { createPGliteFacade } from "../../test/pglite-facade";
import { organizations } from "../../schema/organizations";
import { billingCostRollups } from "../../schema/billing-cost-rollups";
import { billingProviderCostEvidenceVersions } from "../../schema/billing";
import { tediCallCosts } from "../../schema/tedis";
import {
	applyDynamicWorkerCostAllocation,
	getDailyProviderUnitSpend,
	getWorkstationCostCoverage,
	recordBillingProviderUsage,
	recordBillingUsageQuarantines,
	sumDynamicWorkerAllocatedCost,
} from "./provider-usage";
import { listCostRollups, rebuildCostRollupDay } from "./cost-rollups";
import { nativeExecutionEligibilityPredicate } from "./historical-exposure";
import {
	commitUnsettledBillableGatewayScan,
	readCallCostRetentionSample,
	readCallCostSettlementSample,
	scanUnsettledBillableGatewayCalls,
} from "../platform-job-storage";

const at = "2026-11-20T12:00:00.000Z";
const periodStart = "2026-09-01T00:00:00.000Z";
const periodEnd = "2026-10-01T00:00:00.000Z";

for (const store of ["d1", "postgres"] as const)
	describe(`lane 4 billing parity on ${store}`, () => {
		let db: DbClient;
		let query: DbQueryClient;
		let close: () => void | Promise<void>;
		beforeAll(async () => {
			if (store === "postgres") {
				const fixture = await createPGliteFacade();
				db = fixture.db;
				query = fixture.db;
				close = fixture.close;
				for (const migration of readMigrationFiles({
					migrationsFolder: fileURLToPath(
						new URL("../../../drizzle-pg", import.meta.url),
					),
				}))
					for (const ddl of migration.sql) await fixture.engine.exec(ddl);
			} else {
				const sqlite = createMigratedSqlite();
				const facade = createD1Facade(sqlite, { maxBoundParams: 100 });
				db = createDbClient(facade);
				query = createDbQueryClient(facade);
				close = () => {
					if (sqlite.isOpen) sqlite.close();
				};
			}
			await db.insert(coreTable(db, organizations)).values({
				id: "orchard",
				name: "Orchard",
				slug: "orchard",
			});
		}, 60000);
		afterAll(async () => {
			await close?.();
		});

		it("records provider usage once, quarantines in chunks and reports daily spend", async () => {
			const input = {
				id: "usage-1",
				organizationId: "orchard",
				provider: "cloudflare",
				model: "container:standard-1",
				usageKind: "voice_stt" as const,
				unit: "seconds" as const,
				quantity: 10,
				providerCostMicros: 500,
				providerCostQuality: "estimated" as const,
				occurredAt: "2026-11-20T08:00:00.000Z",
				gatewayLogId: "log-1",
				now: at,
			};
			const first = await recordBillingProviderUsage(db, input);
			const second = await recordBillingProviderUsage(db, {
				...input,
				id: "usage-duplicate",
			});
			expect(second.id).toBe(first.id);
			const quarantines = Array.from({ length: 12 }, (_, i) => ({
				gatewayLogId: `quarantine-${i}`,
				organizationId: "orchard",
				reason: "unpriced_usage" as const,
				sourceSnapshotAt: "2026-11-20T08:00:00.000Z",
				createdAt: at,
			}));
			expect(await recordBillingUsageQuarantines(db, quarantines)).toBe(12);
			expect(await recordBillingUsageQuarantines(db, quarantines)).toBe(0);
			const spend = await getDailyProviderUnitSpend(db, {
				usageKind: "voice_stt",
				organizationId: "orchard",
				now: at,
				lookbackDays: 1,
			});
			expect(spend).toMatchObject({
				dailyMicros: 500,
				dailyQuantity: 10,
				usageKind: "voice_stt",
			});
		});

		it("classifies workstation cost coverage identically on both stores", async () => {
			const evidence = {
				pricingStatus: "allocated",
				allocation: {
					basis: "workstation_lease_wall_clock_share",
					chargeSourceRef: "fictional-bill",
					chargePeriod: "2026-08-28T00:00:00.000Z..2026-09-28T00:00:00.000Z",
					chargeTotalMicros: 1000,
					shareBasisPoints: 5000,
				},
			};
			const base = {
				organizationId: "orchard",
				provider: "cloudflare",
				model: "container:standard-1",
				usageKind: "workstation_compute" as const,
				unit: "compute_seconds" as const,
				quantity: 10,
				providerCostMicros: 500,
				providerCostQuality: "provider_reconciled" as const,
				occurredAt: "2026-09-20T00:00:00.000Z",
				gatewayLogId: "coverage-1",
				now: at,
			};
			await recordBillingProviderUsage(db, {
				...base,
				id: "coverage-reconciled",
				metadata: evidence,
			});
			await recordBillingProviderUsage(db, {
				...base,
				id: "coverage-pending",
				gatewayLogId: "coverage-2",
				providerCostQuality: "estimated",
				providerCostMicros: 0,
				metadata: {},
			});
			await recordBillingProviderUsage(db, {
				...base,
				id: "coverage-unproven",
				gatewayLogId: "coverage-3",
				providerCostQuality: "gateway_reported",
				providerCostMicros: 700,
				metadata: { pricingStatus: "pending_allocation" },
			});
			const coverage = await getWorkstationCostCoverage(db, {
				organizationId: "orchard",
				periodStart,
				periodEnd,
			});
			expect(coverage).toMatchObject({
				status: "partial",
				knownAttributedCostMicros: 500,
				total: { rowCount: 3, leaseSeconds: 30 },
				reconciled: { rowCount: 1, leaseSeconds: 10 },
				pending: { rowCount: 1, leaseSeconds: 10 },
				unproven: { rowCount: 1, leaseSeconds: 10 },
			});
		});

		it("allocates anonymous worker cost and sums provider totals identically", async () => {
			for (const [id, quantity] of [
				["worker-a", 3],
				["worker-b", 2],
			] as const)
				await recordBillingProviderUsage(db, {
					id,
					organizationId: "orchard",
					provider: "cloudflare-dynamic-workers",
					model: "worker",
					usageKind: "other",
					unit: "units",
					quantity,
					providerCostMicros: 0,
					providerCostQuality: "estimated",
					occurredAt: "2026-09-15T00:00:00.000Z",
					gatewayLogId: id,
					now: at,
					metadata: { identity: "anonymous" },
				});
			await applyDynamicWorkerCostAllocation(db, {
				periodStart,
				periodEnd,
				totalCostMicros: 10000,
				billedQuantity: 10,
				evidenceRef: "fictional-invoice",
			});
			expect(
				await sumDynamicWorkerAllocatedCost(db, { periodStart, periodEnd }),
			).toEqual({ micros: 5000, rows: 2 });
		});

		it("rebuilds cost rollups and marks organization-days stale on call writes", async () => {
			const calls = coreTable(db, tediCallCosts);
			await db.insert(calls).values({
				id: "call-rollup-1",
				orgId: "orchard",
				gatewayId: "gateway",
				gatewayLogId: "log-rollup-1",
				snapshotAt: "2026-09-20T10:00:00.000Z",
				model: "native",
				provider: "azure-openai",
				inputTokens: 100,
				outputTokens: 5,
				totalTokens: 105,
				costBasis: "unknown",
				dataQuality: "ok",
			});
			await rebuildCostRollupDay(query, "orchard", "2026-09-20", {
				now: new Date("2026-09-25T00:00:00.000Z"),
			});
			const fresh = await listCostRollups(
				query,
				"orchard",
				"2026-09-20",
				"2026-09-20",
			);
			expect(fresh).toHaveLength(1);
			expect(fresh[0]).toMatchObject({
				day: "2026-09-20",
				callCount: 1,
				totalTokens: 105,
			});
			await db.insert(calls).values({
				id: "call-rollup-2",
				orgId: "orchard",
				gatewayId: "gateway",
				gatewayLogId: "log-rollup-2",
				snapshotAt: "2026-09-20T11:00:00.000Z",
				model: "native",
				provider: "azure-openai",
			});
			expect(
				await listCostRollups(query, "orchard", "2026-09-20", "2026-09-20"),
			).toEqual([]);
			const rollups = coreTable(db, billingCostRollups);
			const [stale] = await db
				.select({ stale: rollups.stale })
				.from(rollups)
				.where(eq(rollups.day, "2026-09-20"));
			expect(stale?.stale).toBe(true);
		});

		it("marks rollup days stale when provider cost evidence lands", async () => {
			const calls = coreTable(db, tediCallCosts);
			await db.insert(calls).values({
				id: "call-evidence",
				orgId: "orchard",
				gatewayId: "gateway",
				gatewayLogId: "log-evidence",
				snapshotAt: "2026-10-07T00:00:00Z",
				model: "native",
				provider: "azure-openai",
				inputTokens: 100,
				outputTokens: 5,
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
				totalTokens: 105,
				costBasis: "unknown",
				dataQuality: "quarantined_no_pricing",
				success: true,
				cached: false,
				sessionType: "tedi",
				sessionCount: 1,
				source: "ai-gateway-log",
			});
			await rebuildCostRollupDay(query, "orchard", "2026-10-07", {
				now: new Date("2026-10-10T00:00:00.000Z"),
			});
			expect(
				await listCostRollups(query, "orchard", "2026-10-07", "2026-10-07"),
			).toHaveLength(1);
			const evidence = coreTable(db, billingProviderCostEvidenceVersions);
			await db.insert(evidence).values({
				id: "evidence-1",
				originalOrgId: "orchard",
				sourceGatewayId: "gateway",
				gatewayLogId: "log-evidence",
				sourceCallId: "call-evidence",
				scopeDigest: "a".repeat(64),
				originalSourceDigest: "b".repeat(64),
				occurredAt: "2026-10-07T00:00:00Z",
				recordedAt: "2026-10-07T01:00:00Z",
				provider: "azure-openai",
				nativeModel: "native",
				nativeFactsReceiptDigest: "c".repeat(64),
				basisFactsDigest: "d".repeat(64),
				financialManifestDigest: "e".repeat(64),
				financialWorkId: "financial",
				financialSpecRevision: "spec",
				approvalProposalId: "approval",
				approvalDecisionId: "decision",
				attemptId: "attempt",
				admissionId: "admission",
				createdByActorType: "external_agent",
				createdByActorId: "actor",
				createdBySessionId: "session",
				idempotencyDigest: "f".repeat(64),
				payloadDigest: "1".repeat(64),
				originalTediId: "tedi",
				originalSourceSnapshot: {
					id: "call-evidence",
					orgId: "orchard",
					gatewayId: "gateway",
					gatewayLogId: "log-evidence",
					tediId: "tedi",
					snapshotAt: "2026-10-07T00:00:00Z",
					model: "native",
					provider: "azure-openai",
					inputTokens: 100,
					outputTokens: 5,
					totalTokens: 105,
					cacheReadTokens: 0,
					cacheWriteTokens: 0,
					costBasis: "unknown",
					estimatedCostUsd: null,
					dataQuality: "quarantined_no_pricing",
					sessionType: "tedi",
					source: "ai-gateway-log",
					sessionCount: 1,
					success: true,
					cached: false,
				},
				deploymentScope: {},
				financialManifestSnapshot: {},
				approvalDecisionSnapshot: {},
				originalSourceVersion: 1,
				inputTokens: 100,
				outputTokens: 5,
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
				providerEstimatedCostMicros: 2197,
				financialWorkVersion: 3,
				nativeUsageKnown: true,
				kind: "provider_estimate",
				currency: "USD",
				pricingBasis: "reported_estimate",
				reportedEstimateSnapshot: { original: true },
				reportedCostDecimal: "0.00219662",
				reportedReporter: "cloudflare_ai_gateway",
			});
			expect(
				await listCostRollups(query, "orchard", "2026-10-07", "2026-10-07"),
			).toEqual([]);
		});

		it("pages reserved gateway calls in insertion order", async () => {
			const calls = coreTable(db, tediCallCosts);
			for (const n of [1, 2, 3])
				await db.insert(calls).values({
					id: `call-scan-${n}`,
					orgId: "orchard",
					gatewayId: "gateway",
					gatewayLogId: `log-scan-${n}`,
					// Insertion order, not snapshot order, drives the watermark.
					snapshotAt: `2026-11-20T0${4 - n}:00:00.000Z`,
					model: "native",
					billingReservationId: `reservation-scan-${n}`,
					createdAt: n === 3 ? "2026-09-01" : "2026-08-31",
				});
			const first = await scanUnsettledBillableGatewayCalls(db, {
				limit: 2,
				now: at,
			});
			expect(first.mode).toBe("full");
			expect(first.calls.map(({ call }) => call.id)).toEqual([
				"call-scan-1",
				"call-scan-2",
			]);
			expect(typeof first.throughRowid).toBe("number");
			expect(
				await commitUnsettledBillableGatewayScan(db, first, {
					failedRowids: [],
					now: at,
				}),
			).toBe(true);
			const next = await scanUnsettledBillableGatewayCalls(db, {
				limit: 2,
				now: at,
			});
			expect(next.mode).toBe("incremental");
			expect(next.calls.map(({ call }) => call.id)).toEqual(["call-scan-3"]);
			const empty = await readCallCostRetentionSample(db, "2026-08-31");
			expect(empty).toEqual({
				hasExpiredRows: false,
				rows: [],
				scannedRows: 0,
				scanLimit: 500,
				coverageComplete: true,
				nextCursor: null,
			});

			// Insert >=64 newer non-pending rows below cutoff to prove older pending
			// rows are not crowded out of the oldest-first pending sample.
			for (let i = 0; i < 65; i++) {
				await db.insert(calls).values({
					id: `call-platform-${String(i).padStart(2, "0")}`,
					orgId: null,
					gatewayId: "gateway",
					gatewayLogId: `log-platform-${i}`,
					snapshotAt: "2026-08-31T12:00:00.000Z",
					model: "native",
					createdAt: "2026-08-31T23:59:59.000Z",
				});
			}

			const sample = await readCallCostRetentionSample(db, "2026-09-01");
			const ids = first.calls.map(({ call }) => call.id);
			expect(sample.hasExpiredRows).toBe(true);
			expect(sample.coverageComplete).toBe(true);
			expect(sample.nextCursor).toBeNull();
			expect(sample.scannedRows).toBe(67);
			expect(sample.rows.map(({ id }) => id)).toEqual(ids);
			expect(sample.rows.every(({ pending }) => pending)).toBe(true);

			// Bounded scan + resumable paging across expired rows and sample caps.
			const cappedSample = await readCallCostRetentionSample(db, "2026-09-01", {
				scanLimit: 20,
				sampleLimit: 1,
			});
			expect(cappedSample.coverageComplete).toBe(false);
			expect(cappedSample.rows.map(({ id }) => id)).toEqual([ids[0]]);
			expect(cappedSample.nextCursor).not.toBeNull();

			let cursor = cappedSample.nextCursor;
			let totalScanned = cappedSample.scannedRows;
			const pagedIds = cappedSample.rows.map(({ id }) => id);
			let pages = 1;
			while (cursor) {
				const page = await readCallCostRetentionSample(db, "2026-09-01", {
					after: cursor,
					scanLimit: 20,
				});
				pages++;
				totalScanned += page.scannedRows;
				pagedIds.push(...page.rows.map(({ id }) => id));
				expect(page.scannedRows).toBeLessThanOrEqual(20);
				if (page.coverageComplete) {
					expect(page.nextCursor).toBeNull();
				} else {
					expect(page.nextCursor).not.toBeNull();
				}
				cursor = page.nextCursor;
			}
			expect(pages).toBeGreaterThan(2);
			expect(totalScanned).toBe(67);
			expect(pagedIds).toEqual(ids);
			await recordBillingUsageQuarantines(db, [
				{
					gatewayLogId: "log-scan-1",
					organizationId: "orchard",
					reason: "unpriced_usage",
					sourceSnapshotAt: at,
					createdAt: at,
				},
			]);
			const after = await readCallCostSettlementSample(db, ids);
			expect(after).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						id: ids[0],
						orgId: "orchard",
						pending: false,
						settled: false,
						quarantined: true,
					}),
					expect.objectContaining({
						id: ids[1],
						orgId: "orchard",
						pending: true,
						settled: false,
						quarantined: false,
					}),
				]),
			);
		});

		it("evaluates the native execution eligibility predicate", async () => {
			const owner = {
				orgId: "orchard",
				tediId: "tedi",
				objectId: "a".repeat(64),
			};
			const root = {
				owner,
				objectName: "canonical",
				className: "AgentTediDO",
				path: [],
				generation: 0,
			};
			const origin = ProviderExecutionOriginSchema.parse({
				kind: "unselected_native",
				root,
				selected: {
					owner,
					className: "AgentTediDO",
					identityName: root.objectName,
					facetName: null,
					path: [],
					generation: 0,
				},
				configurationHash: "c".repeat(64),
			});
			const predicate = await nativeExecutionEligibilityPredicate(
				query,
				origin,
				null,
				{
					authorizedAt: at,
					sendBefore: "2026-11-20T12:00:30.000Z",
					settlementMode: "managed",
				},
			);
			// No custody row exists, so the predicate must run and deny.
			const [row] = (await db.all(
				sql`SELECT CASE WHEN ${predicate} THEN 1 ELSE 0 END AS allowed`,
			)) as { allowed: number }[];
			expect(Number(row?.allowed)).toBe(0);
		});
	});
