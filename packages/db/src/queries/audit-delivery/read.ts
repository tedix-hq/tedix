import { and, eq } from "drizzle-orm";
import type { DbClient } from "../../client";
import { postgresClientView } from "../../core-store/client";
import { coreStore, indexedIdPredicates } from "../../core-store/dialect";
import { d1ClientFactory } from "../../d1-client-factory";
import { configureLogStore, getLogStores } from "../../log-stores";
import type { DbQueryClient } from "../../query-client";
import { auditEvents } from "../../schema/audit-events";
import { findLogArchiveRow } from "../../utils/log-archive";
import {
	readLogStores,
	type ReadLogStoresOptions,
} from "../../utils/log-store";
import { auditDeliveryBindings } from "../audit-delivery-context";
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
	if (reading.has(db)) return null;
	const bindings = auditDeliveryBindings(db);
	let queued: T[] = [];
	if (bindings && coreStore(db) === "d1") {
		configureLogStore(db as DbClient, bindings);
		const outbox = d1ClientFactory().createDbClient((db as DbClient).$client);
		reading.add(outbox);
		markAuditOutboxReader(outbox);
		// Read pending first: delivery may remove it after writing the projection.
		queued = [await read(outbox)];
	} else if (coreStore(db) === "postgres") {
		// Rows still queued at the switch were copied into the Postgres outbox.
		const outbox = postgresClientView(db as DbClient);
		reading.add(outbox);
		markAuditOutboxReader(outbox);
		queued = [await read(outbox)];
	}
	const pages = await readLogStores(
		db,
		(store) => {
			reading.add(store);
			return read(store);
		},
		options,
	);
	if (!queued.length) return pages;
	if (pages) return [...pages, ...queued];
	const main =
		coreStore(db) === "postgres"
			? postgresClientView(db as DbClient)
			: d1ClientFactory().createDbClient((db as DbClient).$client);
	reading.add(main);
	return [await read(main), ...queued];
}

/** Read copies in LOGS_DB, where audit_events has a text primary key. */
export async function readProjectedAuditEventsByIds(
	logs: DbQueryClient,
	ids: readonly string[],
) {
	const [first, ...rest] = indexedIdPredicates(logs, auditEvents.id, ids).map(
		(predicate) => logs.select().from(auditEvents).where(predicate),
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
	);
}
