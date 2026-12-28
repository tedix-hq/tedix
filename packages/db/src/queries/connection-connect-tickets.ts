import { and, asc, eq, gt, inArray, lt } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import {
	type ConnectionConnectTicketRow,
	type NewConnectionConnectTicketRow,
} from "../schema/connection-connect-tickets";
import { connectionConnectTickets } from "../schema-pg/tables/connections";

export async function stageConnectionConnectTicket(
	db: DbQueryClient,
	row: NewConnectionConnectTicketRow,
): Promise<ConnectionConnectTicketRow> {
	const rows = await db
		.insert(connectionConnectTickets)
		.values(row)
		.returning();
	return rows[0]!;
}

export async function getConnectionConnectTicketByHash(
	db: DbQueryClient,
	ticketHash: string,
): Promise<ConnectionConnectTicketRow | undefined> {
	const rows = await db
		.select()
		.from(connectionConnectTickets)
		.where(eq(connectionConnectTickets.ticketHash, ticketHash))
		.limit(1);
	return rows[0];
}

/**
 * Redeem exactly once: the update matches only a staged, unexpired ticket of
 * this person in this organization, so two concurrent returns cannot both win.
 */
export async function redeemConnectionConnectTicket(
	db: DbQueryClient,
	params: {
		id: string;
		organizationId: string;
		userId: string;
		now: string;
	},
): Promise<ConnectionConnectTicketRow | undefined> {
	const rows = await db
		.update(connectionConnectTickets)
		.set({ status: "redeemed", redeemedAt: params.now })
		.where(
			and(
				eq(connectionConnectTickets.id, params.id),
				eq(connectionConnectTickets.organizationId, params.organizationId),
				eq(connectionConnectTickets.userId, params.userId),
				eq(connectionConnectTickets.status, "staged"),
				gt(connectionConnectTickets.expiresAt, params.now),
			),
		)
		.returning();
	return rows[0];
}

/** Expired tickets stay this long so a late redeem still reads "took too long". */
export const CONNECT_TICKET_DELETE_GRACE_MS = 24 * 60 * 60 * 1000;

export interface PruneConnectTicketsOptions {
	batchSize?: number;
	maxBatches?: number;
}

/**
 * Delete tickets, staged or redeemed, that expired before the grace period.
 * Unexpired tickets are never touched, so a connect in progress keeps its row.
 */
export async function pruneExpiredConnectionConnectTickets(
	db: DbQueryClient,
	now: Date,
	{ batchSize = 200, maxBatches = 10 }: PruneConnectTicketsOptions = {},
): Promise<{
	deletedRows: number;
	batches: number;
	stoppedBy: "drained" | "limit";
}> {
	const cutoff = new Date(
		now.getTime() - CONNECT_TICKET_DELETE_GRACE_MS,
	).toISOString();
	let deletedRows = 0;
	for (let batch = 1; batch <= maxBatches; batch++) {
		const deleted = await db
			.delete(connectionConnectTickets)
			.where(
				// bound-params: a SQL subquery, not a caller-supplied list.
				inArray(
					connectionConnectTickets.id,
					db
						.select({ id: connectionConnectTickets.id })
						.from(connectionConnectTickets)
						.where(lt(connectionConnectTickets.expiresAt, cutoff))
						.orderBy(
							asc(connectionConnectTickets.expiresAt),
							asc(connectionConnectTickets.id),
						)
						.limit(batchSize),
				),
			)
			.returning({ id: connectionConnectTickets.id });
		deletedRows += deleted.length;
		if (deleted.length < batchSize)
			return { deletedRows, batches: batch, stoppedBy: "drained" };
	}
	return { deletedRows, batches: maxBatches, stoppedBy: "limit" };
}
