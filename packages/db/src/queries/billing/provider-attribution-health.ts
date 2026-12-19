/** Provider attribution health: ownership, pricing and receipt coverage of platform token calls. */

import { and, desc, eq, exists, gte, isNull, lt, or, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { booleanValue, coreStore, likeText } from "../../core-store/dialect";
import {
	billingUsageCharges as schemaBillingUsageCharges,
	billingUsageQuarantines as schemaBillingUsageQuarantines,
	billingUsageReservations as schemaBillingUsageReservations,
} from "../../schema/billing-usage";
import { providerExecutionAttempts as schemaProviderExecutionAttempts } from "../../schema/provider-executions";
import { tediCallCosts } from "../../schema/tedi-usage";
import { notSame, sumFlag, wholeSum } from "./provider-health-sql";

/** Platform-only token observations: ownership, pricing and receipt coverage are separate. */
export async function getRecentProviderAttributionHealth(
	db: DbClient,
	window: { sinceInclusive: string; untilExclusive: string },
) {
	const sinceMs = Date.parse(window.sinceInclusive);
	const untilMs = Date.parse(window.untilExclusive);
	if (
		!Number.isFinite(sinceMs) ||
		!Number.isFinite(untilMs) ||
		sinceMs >= untilMs
	)
		throw new Error("Invalid provider attribution health window");
	const sinceInclusive = new Date(sinceMs).toISOString();
	const untilExclusive = new Date(untilMs).toISOString();
	const postgres = coreStore(db) === "postgres";
	const call = coreTable(db, tediCallCosts);
	const reservations = coreTable(db, schemaBillingUsageReservations);
	const attempts = coreTable(db, schemaProviderExecutionAttempts);
	const charges = coreTable(db, schemaBillingUsageCharges);
	const quarantines = coreTable(db, schemaBillingUsageQuarantines);
	const observations = db.$with("observations").as(
		db
			.select({
				provider: call.provider,
				success: call.success,
				totalTokens: call.totalTokens,
				billingReservationId: call.billingReservationId,
				ownership:
					sql<string>`CASE WHEN ${call.orgId} IS NULL THEN 'unproven' ELSE 'attributed' END`.as(
						"ownership",
					),
				pricing:
					sql<string>`CASE WHEN ${call.dataQuality} = 'ok' AND ${call.costBasis} <> 'unknown' AND ${call.estimatedCostUsd} >= 0 THEN 'priced' ELSE 'incomplete' END`.as(
						"pricing",
					),
				// A wallet hold lives in a Durable Object; its dispatch fence is the
				// D1 proof that the call and the hold belong together.
				reservationMatch: or(
					exists(
						db
							.select({ one: sql`1` })
							.from(reservations)
							.where(
								and(
									eq(reservations.id, call.billingReservationId),
									eq(reservations.organizationId, call.orgId),
								),
							),
					),
					exists(
						db
							.select({ one: sql`1` })
							.from(attempts)
							.where(
								and(
									eq(attempts.id, call.executionId),
									eq(attempts.billingReservationId, call.billingReservationId),
									eq(attempts.organizationId, call.orgId),
								),
							),
					),
				)!.as("reservation_match"),
				expiredMatch: exists(
					db
						.select({ one: sql`1` })
						.from(reservations)
						.where(
							and(
								eq(reservations.id, call.billingReservationId),
								eq(reservations.organizationId, call.orgId),
								eq(reservations.status, "expired"),
							),
						),
				).as("expired_match"),
				chargeMatch: exists(
					db
						.select({ one: sql`1` })
						.from(charges)
						.where(
							and(
								eq(charges.gatewayLogId, call.gatewayLogId),
								eq(charges.reservationId, call.billingReservationId),
								eq(charges.organizationId, call.orgId),
							),
						),
				).as("charge_match"),
				chargeConflict: exists(
					db
						.select({ one: sql`1` })
						.from(charges)
						.where(
							and(
								eq(charges.gatewayLogId, call.gatewayLogId),
								sql`(${notSame(db, charges.reservationId, call.billingReservationId)} OR ${notSame(db, charges.organizationId, call.orgId)})`,
							),
						),
				).as("charge_conflict"),
				holdMatch: exists(
					db
						.select({ one: sql`1` })
						.from(quarantines)
						.where(
							and(
								eq(quarantines.gatewayLogId, call.gatewayLogId),
								eq(quarantines.organizationId, call.orgId),
								eq(quarantines.sourceSnapshotAt, call.snapshotAt),
							),
						),
				).as("hold_match"),
				holdConflict: exists(
					db
						.select({ one: sql`1` })
						.from(quarantines)
						.where(
							and(
								eq(quarantines.gatewayLogId, call.gatewayLogId),
								sql`(${notSame(db, quarantines.organizationId, call.orgId)} OR ${quarantines.organizationId} IS NULL OR ${notSame(db, quarantines.sourceSnapshotAt, call.snapshotAt)})`,
							),
						),
				).as("hold_conflict"),
			})
			.from(call)
			.where(
				and(
					gte(call.snapshotAt, sinceInclusive),
					lt(call.snapshotAt, untilExclusive),
					sql`${call.provider} IN ('azure-openai','workers-ai')`,
					sql`(${call.source} = 'ai-gateway-log' OR ${likeText(db, call.source, "ai-gateway-log:%")})`,
					isNull(call.usageKind),
					sql`${call.source} NOT IN ('ai-gateway-log:voice-stt','ai-gateway-log:voice-tts')`,
				),
			),
	);
	const o = observations;
	const classified = db.$with("classified").as(
		db
			.select({
				provider: o.provider,
				totalTokens: o.totalTokens,
				billingReservationId: o.billingReservationId,
				ownership: o.ownership,
				pricing: o.pricing,
				chargeMatch: o.chargeMatch,
				chargeConflict: o.chargeConflict,
				holdMatch: o.holdMatch,
				holdConflict: o.holdConflict,
				expiredObserved:
					sql<number>`CASE WHEN ${o.expiredMatch} AND ${o.success} = ${booleanValue(db, true)} AND ${o.totalTokens} > 0 THEN 1 ELSE 0 END`.as(
						"expired_observed",
					),
				disposition: sql<string>`CASE
					WHEN ${o.chargeMatch} THEN 'settled'
					WHEN (${o.billingReservationId} IS NOT NULL AND NOT ${o.reservationMatch}) OR ${o.chargeConflict} OR ${o.holdConflict} THEN 'relationship_unproven'
					WHEN ${o.holdMatch} THEN 'held'
					ELSE 'unresolved'
				END`.as("disposition"),
			})
			.from(o),
	);
	const c = classified;
	const grouped = db.$with("grouped").as(
		db
			.select({
				provider: c.provider,
				ownership: c.ownership,
				pricing: c.pricing,
				disposition: c.disposition,
				rowCount: sql<number>`COUNT(*)`.as("row_count"),
				tokens: wholeSum(db, sql`COALESCE(SUM(${c.totalTokens}),0)`).as(
					"tokens",
				),
			})
			.from(c)
			.groupBy(c.provider, c.ownership, c.pricing, c.disposition),
	);
	const totals = db.$with("totals").as(
		db
			.select({
				invalidTokenRows: sql<number>`COALESCE(SUM(${
					postgres
						? sql`CASE WHEN pg_typeof(${c.totalTokens}) NOT IN ('smallint','integer','bigint') OR ${c.totalTokens} < 0 OR ${c.totalTokens} > 9007199254740991 THEN 1 ELSE 0 END`
						: sql`typeof(${c.totalTokens}) <> 'integer' OR ${c.totalTokens} < 0 OR ${c.totalTokens} > 9007199254740991`
				}),0)`.as("invalidTokenRows"),
				totalRows: sql<number>`COUNT(*)`.as("totalRows"),
				totalTokens: wholeSum(db, sql`COALESCE(SUM(${c.totalTokens}),0)`).as(
					"totalTokens",
				),
				unattributedRows:
					sql<number>`COALESCE(SUM(${sumFlag(db, sql`${c.ownership} = 'unproven'`)}),0)`.as(
						"unattributedRows",
					),
				unattributedTokens: wholeSum(
					db,
					sql`COALESCE(SUM(CASE WHEN ${c.ownership} = 'unproven' THEN ${c.totalTokens} ELSE 0 END),0)`,
				).as("unattributedTokens"),
				expiredObservedRows: wholeSum(
					db,
					sql`COALESCE(SUM(${c.expiredObserved}),0)`,
				).as("expiredObservedRows"),
				expiredReservations:
					sql<number>`COUNT(DISTINCT CASE WHEN ${postgres ? sql`${c.expiredObserved} <> 0` : c.expiredObserved} THEN ${c.billingReservationId} END)`.as(
						"expiredReservations",
					),
				expiredUnresolvedRows:
					sql<number>`COALESCE(SUM(${sumFlag(db, postgres ? sql`${c.expiredObserved} <> 0 AND ${c.disposition} = 'unresolved'` : sql`${c.expiredObserved} AND ${c.disposition} = 'unresolved'`)}),0)`.as(
						"expiredUnresolvedRows",
					),
				expiredHeldRows:
					sql<number>`COALESCE(SUM(${sumFlag(db, postgres ? sql`${c.expiredObserved} <> 0 AND ${c.disposition} = 'held'` : sql`${c.expiredObserved} AND ${c.disposition} = 'held'`)}),0)`.as(
						"expiredHeldRows",
					),
				expiredSettledRows:
					sql<number>`COALESCE(SUM(${sumFlag(db, postgres ? sql`${c.expiredObserved} <> 0 AND ${c.disposition} = 'settled'` : sql`${c.expiredObserved} AND ${c.disposition} = 'settled'`)}),0)`.as(
						"expiredSettledRows",
					),
				relationshipUnprovenRows:
					sql<number>`COALESCE(SUM(${sumFlag(db, sql`${c.disposition} = 'relationship_unproven'`)}),0)`.as(
						"relationshipUnprovenRows",
					),
				historicalHoldRows:
					sql<number>`COALESCE(SUM(${sumFlag(db, sql`${c.chargeMatch} AND ${c.holdMatch}`)}),0)`.as(
						"historicalHoldRows",
					),
				conflictingReceiptRows:
					sql<number>`COALESCE(SUM(${sumFlag(db, sql`${c.chargeConflict} OR ${c.holdConflict}`)}),0)`.as(
						"conflictingReceiptRows",
					),
			})
			.from(c),
	);
	const rows = (await db
		.with(observations, classified, grouped, totals)
		.select({
			invalidTokenRows: totals.invalidTokenRows,
			totalRows: totals.totalRows,
			totalTokens: totals.totalTokens,
			unattributedRows: totals.unattributedRows,
			unattributedTokens: totals.unattributedTokens,
			expiredObservedRows: totals.expiredObservedRows,
			expiredReservations: totals.expiredReservations,
			expiredUnresolvedRows: totals.expiredUnresolvedRows,
			expiredHeldRows: totals.expiredHeldRows,
			expiredSettledRows: totals.expiredSettledRows,
			relationshipUnprovenRows: totals.relationshipUnprovenRows,
			historicalHoldRows: totals.historicalHoldRows,
			conflictingReceiptRows: totals.conflictingReceiptRows,
			provider: grouped.provider,
			ownership: grouped.ownership,
			pricing: grouped.pricing,
			disposition: grouped.disposition,
			rowCount: grouped.rowCount,
			tokens: grouped.tokens,
			totalGroups: sql<number>`${db.select({ count: sql`COUNT(*)` }).from(grouped)}`,
		})
		.from(totals)
		.leftJoin(grouped, sql`1=1`)
		.orderBy(
			desc(grouped.rowCount),
			grouped.provider,
			grouped.ownership,
			grouped.pricing,
			grouped.disposition,
		)
		.limit(10)) as Array<{
		provider: string | null;
		ownership: string | null;
		pricing: string | null;
		disposition: string | null;
		rowCount: number | null;
		tokens: number | null;
		totalRows: number;
		totalTokens: number;
		unattributedRows: number;
		unattributedTokens: number;
		expiredObservedRows: number;
		expiredReservations: number;
		expiredUnresolvedRows: number;
		expiredHeldRows: number;
		expiredSettledRows: number;
		relationshipUnprovenRows: number;
		historicalHoldRows: number;
		conflictingReceiptRows: number;
		totalGroups: number;
		invalidTokenRows: number;
	}>;
	const row = rows[0]!;
	if (row.invalidTokenRows !== 0)
		throw new Error("Invalid provider attribution health source tokens");
	const count = (value: number) => {
		if (!Number.isSafeInteger(value) || value < 0)
			throw new Error("Invalid provider attribution health aggregate");
		return value;
	};
	return {
		totalRows: count(row.totalRows),
		totalTokens: count(row.totalTokens),
		unattributedRows: count(row.unattributedRows),
		unattributedTokens: count(row.unattributedTokens),
		expiredObservedRows: count(row.expiredObservedRows),
		expiredReservations: count(row.expiredReservations),
		expiredUnresolvedRows: count(row.expiredUnresolvedRows),
		expiredHeldRows: count(row.expiredHeldRows),
		expiredSettledRows: count(row.expiredSettledRows),
		relationshipUnprovenRows: count(row.relationshipUnprovenRows),
		historicalHoldRows: count(row.historicalHoldRows),
		conflictingReceiptRows: count(row.conflictingReceiptRows),
		omittedGroupCount: Math.max(
			0,
			count(row.totalGroups) - rows.filter((r) => r.ownership !== null).length,
		),
		groups: rows
			.filter((r) => r.ownership !== null)
			.map((r) => ({
				provider: r.provider!,
				ownership: r.ownership!,
				pricing: r.pricing!,
				disposition: r.disposition!,
				rowCount: count(r.rowCount!),
				tokens: count(r.tokens!),
			})),
	};
}
