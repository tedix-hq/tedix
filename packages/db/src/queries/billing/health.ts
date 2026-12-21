import { and, eq, gte, isNotNull, notExists, sql } from "drizzle-orm";
import { union } from "drizzle-orm/sqlite-core";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { coreStore } from "../../core-store/dialect";
import {
	anyBillingReservation,
	billingUsageCharges as schemaBillingUsageCharges,
	billingUsageQuarantines as schemaBillingUsageQuarantines,
	billingUsageReservations as schemaBillingUsageReservations,
} from "../../schema/billing-usage";
import { providerExecutionAttempts as schemaProviderExecutionAttempts } from "../../schema/provider-executions";
import { tediCallCosts } from "../../schema/tedi-usage";

export interface BillingSettlementHealth {
	unsettledReservedSuccessCount: number;
	oldestUnsettledAt: string | null;
	latestSettledAt: string | null;
	quarantined24h: number;
}

/**
 * `unsettledSince` bounds the unsettled count to calls whose reservation was
 * created after it. Without a bound this walked every recorded model call
 * (about a million rows, 5.4 s) and held up every other read of the database,
 * sign-in lookups included, while it ran.
 */
export async function getBillingSettlementHealth(
	db: DbClient,
	since24h: string,
	unsettledSince: string,
): Promise<BillingSettlementHealth> {
	const postgres = coreStore(db) === "postgres";
	const reservationsTable = coreTable(db, schemaBillingUsageReservations);
	const attemptsTable = coreTable(db, schemaProviderExecutionAttempts);
	const callsTable = coreTable(db, tediCallCosts);
	const chargesTable = coreTable(db, schemaBillingUsageCharges);
	const quarantinesTable = coreTable(db, schemaBillingUsageQuarantines);
	const recentReservations = db
		.select({ id: sql<string>`${reservationsTable.id}`.as("id") })
		.from(
			postgres
				? sql`${reservationsTable}`
				: sql`${reservationsTable} INDEXED BY idx_billing_reservation_newest`,
		)
		.where(
			and(
				postgres
					? sql`${reservationsTable.createdAt} >= ''`
					: anyBillingReservation,
				gte(reservationsTable.createdAt, unsettledSince),
			),
		);
	const recentWalletHolds = db
		.select({
			id: sql<string>`${attemptsTable.billingReservationId}`.as("id"),
		})
		.from(attemptsTable)
		.where(
			and(
				gte(attemptsTable.authorizedAt, unsettledSince),
				isNotNull(attemptsTable.billingReservationId),
			),
		);
	// UNION counts a call once even when its hold has both kinds of evidence.
	const recentReservationIds = union(recentReservations, recentWalletHolds).as(
		"recent_reservation_ids",
	);
	// One D1 batch reads every figure from the same snapshot.
	const [calls, charges, quarantines] = await db.batch([
		db
			.select({
				unsettledReservedSuccessCount: sql<number>`COUNT(*)`.as(
					"unsettledReservedSuccessCount",
				),
				oldestUnsettledAt: sql<string | null>`MIN(${callsTable.snapshotAt})`.as(
					"oldestUnsettledAt",
				),
			})
			.from(recentReservationIds)
			// CROSS JOIN keeps recent holds outside the call lookup in SQLite's
			// loop order; an inner join may start with the entire call history.
			.crossJoin(callsTable)
			.where(
				and(
					eq(callsTable.billingReservationId, recentReservationIds.id),
					eq(callsTable.success, true),
					isNotNull(callsTable.orgId),
					notExists(
						db
							.select({ one: sql`1` })
							.from(chargesTable)
							.where(eq(chargesTable.gatewayLogId, callsTable.gatewayLogId)),
					),
					notExists(
						db
							.select({ one: sql`1` })
							.from(quarantinesTable)
							.where(
								eq(quarantinesTable.gatewayLogId, callsTable.gatewayLogId),
							),
					),
				),
			),
		db
			.select({
				latestSettledAt: sql<string | null>`MAX(${chargesTable.createdAt})`.as(
					"latestSettledAt",
				),
			})
			.from(chargesTable),
		db
			.select({
				quarantined24h: sql<number>`COUNT(*)`.as("quarantined24h"),
			})
			.from(quarantinesTable)
			.where(gte(quarantinesTable.createdAt, since24h)),
	]);
	const row: Record<string, unknown> = {
		...calls[0],
		...charges[0],
		...quarantines[0],
	};
	return {
		unsettledReservedSuccessCount: Number(
			row.unsettledReservedSuccessCount ?? 0,
		),
		oldestUnsettledAt:
			typeof row.oldestUnsettledAt === "string" ? row.oldestUnsettledAt : null,
		latestSettledAt:
			typeof row.latestSettledAt === "string" ? row.latestSettledAt : null,
		quarantined24h: Number(row.quarantined24h ?? 0),
	};
}
