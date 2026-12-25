import { and, eq, inArray } from "drizzle-orm";
import type { DbClient } from "../../client";
import { postgresClientView } from "../../core-store/client";
import { getLogStores, isLogPartition } from "../../log-stores";
import type { DbQueryClient } from "../../query-client";
import { auditEvents } from "../../schema/audit-events";
import { chunkForBoundParams } from "../../utils/batch";
import { findLogArchiveRow } from "../../utils/log-archive";
import {
	readLogStores,
	type ReadLogStoresOptions,
} from "../../utils/log-store";
import {
	auditReadColumns,
	auditReadTable,
	markAuditOutboxReader,
} from "./tables";

const reading = new WeakSet<object>();

/** Existing historical stores plus pending delivery, visible before the next drain. */
export async function readAuditStores<T>(
	db: object,
	read: (store: DbQueryClient) => Promise<T>,
	options: ReadLogStoresOptions = {},
): Promise<T[] | null> {
	// A log partition holds only its own rows: no pending delivery or other store.
	if (reading.has(db) || isLogPartition(db)) return null;
	// Read pending first: delivery may remove it after writing the projection.
	const outbox = postgresClientView(db as DbClient);
	reading.add(outbox);
	markAuditOutboxReader(outbox);
	const queued = [await read(outbox)];
	const pages = await readLogStores(
		db,
		(store) => {
			reading.add(store);
			return read(store);
		},
		options,
	);
	if (pages) return [...pages, ...queued];
	const main = postgresClientView(db as DbClient);
	reading.add(main);
	return [await read(main), ...queued];
}

/** Read copies in LOGS_DB, where audit_events has a text primary key. */
export async function readProjectedAuditEventsByIds(
	logs: DbQueryClient,
	ids: readonly string[],
) {
	const [first, ...rest] = chunkForBoundParams([...new Set(ids)], 100).map(
		(chunk) =>
			logs.select().from(auditEvents).where(inArray(auditEvents.id, chunk)),
	);
	if (!first) return [];
	return rest.length
		? (await logs.batch([first, ...rest])).flat()
		: await first;
}

export async function readAuditEventById(
	db: DbQueryClient,
	organizationId: string,
	id: string,
) {
	const read = async (store: DbQueryClient) => {
		const table = auditReadTable(store);
		return store
			.select(auditReadColumns(store))
			.from(table)
			.where(and(eq(table.organizationId, organizationId), eq(table.id, id)))
			.limit(1);
	};
	const pages = await readAuditStores(db, read);
	const found = pages ? pages.flat()[0] : (await read(db))[0];
	if (found) return found;
	return findLogArchiveRow<typeof auditEvents.$inferSelect>(
		getLogStores(db)?.archives ?? [],
		{ table: "audit_events", ownerId: organizationId },
		(row) => row.id === id,
		{ id: { in: [id] } },
	);
}
