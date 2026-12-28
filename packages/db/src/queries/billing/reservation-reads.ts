/** Reads of admitted inference reservations: token estimates, voice holds and freshness. */

import { and, desc, eq, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { billingUsageReservations } from "../../schema-pg/tables/billing";
import { pgTextArray } from "../../core-store/pg-sql";

/** Admitted token estimates, for pricing a call whose provider usage was lost. */
export async function getBillingReservationTokenEstimates(
	db: DbClient,
	reservationIds: string[],
) {
	if (reservationIds.length === 0) return [];
	return (
		db
			.select({
				id: billingUsageReservations.id,
				estimatedInputTokens: billingUsageReservations.estimatedInputTokens,
				estimatedOutputTokens: billingUsageReservations.estimatedOutputTokens,
			})
			.from(billingUsageReservations)
			// bound-params: callers pass one AI Gateway log page, at most 50 rows.
			.where(
				sql`${billingUsageReservations.id} = ANY(${pgTextArray(reservationIds)}::text[])`,
			)
	);
}

export async function getVoiceBillingReservation(
	db: DbClient,
	input: { organizationId: string; reservationId: string },
) {
	const [row] = await db
		.select()
		.from(billingUsageReservations)
		.where(
			and(
				eq(billingUsageReservations.organizationId, input.organizationId),
				eq(billingUsageReservations.id, input.reservationId),
				eq(
					billingUsageReservations.idempotencyKey,
					`voice:${input.reservationId}`,
				),
			),
		)
		.limit(1);
	return row ?? null;
}

export interface BillingReservationFreshness {
	/** Newest admitted inference reservation in the last 30 days. */
	maxCreatedAt: string | null;
}

/**
 * Activity side of the Gateway-metering freshness comparison. Reservations
 * are written before provider inference, so they are the durable proof that
 * the Gateway ledger should subsequently advance. Rejected admission creates
 * no row and therefore cannot produce a false metering-dark signal.
 *
 * Reads one row: the last entry of idx_billing_reservation_newest.
 */
export async function getBillingReservationFreshness(
	db: DbClient,
	nowMs: number,
): Promise<BillingReservationFreshness> {
	const iso30d = new Date(nowMs - 30 * 24 * 60 * 60 * 1000).toISOString();
	const rows = await db
		.select({ maxCreatedAt: billingUsageReservations.createdAt })
		.from(billingUsageReservations)
		.where(sql`${billingUsageReservations.createdAt} >= ${iso30d}`)
		.orderBy(desc(billingUsageReservations.createdAt))
		.limit(1);
	return { maxCreatedAt: rows[0]?.maxCreatedAt ?? null };
}
