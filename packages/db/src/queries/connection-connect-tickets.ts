import { and, asc, eq, gt, inArray, lt } from "drizzle-orm";
import { coreTable } from "../core-store/client";
import type { DbQueryClient } from "../query-client";
import {
	connectionConnectTickets as d1ConnectionConnectTickets,
	type ConnectionConnectTicketRow,
	type NewConnectionConnectTicketRow,
} from "../schema/connection-connect-tickets";

export async function stageConnectionConnectTicket(
	db: DbQueryClient,
	row: NewConnectionConnectTicketRow,
): Promise<ConnectionConnectTicketRow> {
	const connectionConnectTickets = coreTable(db, d1ConnectionConnectTickets);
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
	const connectionConnectTickets = coreTable(db, d1ConnectionConnectTickets);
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
	const connectionConnectTickets = coreTable(db, d1ConnectionConnectTickets);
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
	const tickets = coreTable(db, d1ConnectionConnectTickets);
	const cutoff = new Date(
		now.getTime() - CONNECT_TICKET_DELETE_GRACE_MS,
	).toISOString();
	let deletedRows = 0;
	for (let batch = 1; batch <= maxBatches; batch++) {
		const deleted = await db
			.delete(tickets)
			.where(
				// bound-params: a SQL subquery, not a caller-supplied list.
				inArray(
					tickets.id,
					db
						.select({ id: tickets.id })
						.from(tickets)
						.where(lt(tickets.expiresAt, cutoff))
						.orderBy(asc(tickets.expiresAt), asc(tickets.id))
						.limit(batchSize),
				),
			)
			.returning({ id: tickets.id });
		deletedRows += deleted.length;
		if (deleted.length < batchSize)
			return { deletedRows, batches: batch, stoppedBy: "drained" };
	}
	return { deletedRows, batches: maxBatches, stoppedBy: "limit" };
}
