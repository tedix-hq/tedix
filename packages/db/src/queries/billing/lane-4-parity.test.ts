import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { coreTable } from "../../core-store/client";
import { createDbClient, type DbClient } from "../../client";
import type { DbQueryClient } from "../../query-client";
import { createDbQueryClient } from "../../query-client";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import { createMigratedPostgres } from "../../test/test-postgres";
import { organizations } from "../../schema/organizations";
import { billingCostRollups } from "../../schema/billing-cost-rollups";
import { billingProviderCostEvidenceVersions } from "../../schema/billing-provider-costs";
import { tediCallCosts } from "../../schema/tedi-usage";
import {
	applyDynamicWorkerCostAllocation,
	sumDynamicWorkerAllocatedCost,
} from "./dynamic-worker-allocation";
import { getDailyProviderUnitSpend } from "./provider-unit-spend";
import { recordBillingProviderUsage } from "./provider-usage";
import { recordBillingUsageQuarantines } from "./usage-quarantines";
import {
	foldCostRollupDays,
	listCostRollups,
	rebuildCostRollupDay,
} from "./cost-rollups";
import {
	readCallCostRetentionSample,
	readCallCostSettlementSample,
} from "../call-cost-retention-sample";
import {
	commitUnsettledBillableGatewayScan,
	scanUnsettledBillableGatewayCalls,
} from "../unsettled-gateway-calls";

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
				const fixture = await createMigratedPostgres();
				db = fixture.db;
				query = fixture.db;
				close = fixture.close;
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

		it("rebuilds a cost rollup day beside a copied rollup id and folds reads", async () => {
			await db.insert(coreTable(db, tediCallCosts)).values({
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
			// A row copied from D1 keeps its id; the rebuild must not reuse it.
			await db.insert(coreTable(db, billingCostRollups)).values({
				id: 1,
				organizationId: "orchard",
				day: "2026-09-19",
				sessionType: "kernel",
				source: "copied",
				model: "native",
				costBasis: "unknown",
				success: true,
				inputTokens: 0,
				outputTokens: 0,
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
				totalTokens: 0,
				estimatedCostUsd: 0,
				callCount: 1,
				pricedCallCount: 0,
				unpricedTokens: 0,
				reviewedCallCount: 0,
				reviewedTokens: 0,
				reviewedCostMicros: 0,
				retiredCallCount: 0,
				latestSnapshotAt: "2026-09-19T10:00:00.000Z",
				latestCallId: "copied-call",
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
			// Reads fold days without a fresh rollup to the same rows, as numbers.
			expect(
				await foldCostRollupDays(query, "orchard", "2026-09-19", "2026-09-21"),
			).toEqual(fresh);
		});

		it("keeps provider cost evidence append-only with one supersession per version", async () => {
			const evidence = coreTable(db, billingProviderCostEvidenceVersions);
			const root = {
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
			} satisfies typeof evidence.$inferInsert;
			await db.insert(evidence).values(root);
			const version = (
				id: string,
				overrides: Partial<typeof evidence.$inferInsert> = {},
			) => ({
				...root,
				id,
				idempotencyDigest: id,
				supersedesEvidenceVersionId: "evidence-1",
				...overrides,
			});
			await db.insert(evidence).values(version("evidence-2"));
			// Drizzle wraps driver errors; the guard's message is on the cause.
			const rejection = async (write: PromiseLike<unknown>) => {
				try {
					await write;
				} catch (error) {
					const cause = (error as { cause?: unknown }).cause;
					return `${String(error)} ${String(cause)}`;
				}
				return "accepted";
			};
			for (const rejected of [
				version("evidence-branch"),
				version("evidence-cross", {
					sourceCallId: "other-call",
					supersedesEvidenceVersionId: "evidence-2",
				}),
				version("evidence-missing", { supersedesEvidenceVersionId: "absent" }),
				version("evidence-self", {
					supersedesEvidenceVersionId: "evidence-self",
				}),
			])
				expect(await rejection(db.insert(evidence).values(rejected))).toMatch(
					/invalid evidence parent/,
				);
			expect(
				await rejection(
					db
						.insert(evidence)
						.values(
							version("evidence-root", { supersedesEvidenceVersionId: null }),
						),
				),
			).toMatch(/unique/i);
			expect(
				await rejection(
					db
						.update(evidence)
						.set({ providerEstimatedCostMicros: 1 })
						.where(eq(evidence.id, "evidence-1")),
				),
			).toMatch(/immutable cost evidence/);
			expect(
				await rejection(
					db.delete(evidence).where(eq(evidence.id, "evidence-1")),
				),
			).toMatch(/immutable cost evidence/);
			expect(
				await rejection(
					db.insert(coreTable(db, tediCallCosts)).values({
						id: "call-unattributed",
						gatewayId: "gateway",
						gatewayLogId: "log-unattributed",
						snapshotAt: "2026-10-07T00:00:00Z",
						model: "native",
						success: true,
						sessionType: "kernel",
					}),
				),
			).toMatch(/org_id is required/);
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
			expect(
				(await readCallCostRetentionSample(db, "2026-08-31")).hasExpiredRows,
			).toBe(false);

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
			expect(sample).toMatchObject({
				hasExpiredRows: true,
				coverageComplete: true,
				scannedRows: 67,
			});
			expect(sample.rows.map(({ id }) => id)).toEqual(ids);
			expect(sample.rows.every(({ pending }) => pending)).toBe(true);

			// Bounded scan + resumable paging across expired rows and sample caps.
			const cappedSample = await readCallCostRetentionSample(db, "2026-09-01", {
				scanLimit: 20,
				sampleLimit: 1,
			});
			expect(cappedSample.rows.map(({ id }) => id)).toEqual([ids[0]]);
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
	});
