import { and, eq, gte, isNotNull, notExists, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import {
	billingUsageCharges as chargesTable,
	billingUsageQuarantines as quarantinesTable,
	billingUsageReservations as reservationsTable,
} from "../../schema-pg/tables/billing";
import { providerExecutionAttempts as attemptsTable } from "../../schema-pg/tables/routing";
import { tediCallCosts as callsTable } from "../../schema-pg/tables/tedis";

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
	const recentReservations = db
		.select({ id: sql<string>`${reservationsTable.id}`.as("id") })
		.from(reservationsTable)
		.where(
			and(
				sql`${reservationsTable.createdAt} >= ''`,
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
	const recentReservationIds = recentReservations
		.union(recentWalletHolds)
		.as("recent_reservation_ids");
	// Read all settlement figures in one batch.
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
