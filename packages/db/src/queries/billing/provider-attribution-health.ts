/** Provider attribution health: ownership, pricing and receipt coverage of platform token calls. */

import { and, desc, eq, exists, gte, isNull, lt, or, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { booleanValue, likeText } from "../../core-store/dialect";
import {
	billingUsageCharges as schemaBillingUsageCharges,
	billingUsageQuarantines as schemaBillingUsageQuarantines,
	billingUsageReservations as schemaBillingUsageReservations,
} from "../../schema/billing-usage";
import { providerExecutionAttempts as schemaProviderExecutionAttempts } from "../../schema/provider-executions";
import { tediCallCosts } from "../../schema/tedi-usage";
import {
	attributionTotals,
	formatAttributionHealth,
} from "./provider-attribution-aggregates";
import { notSame, wholeSum } from "./provider-health-sql";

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
	const totals = db
		.$with("totals")
		.as(db.select(attributionTotals(db, c)).from(c));
	const rows = await db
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
		.limit(10);
	return formatAttributionHealth(rows);
}
