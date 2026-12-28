import { Column, is, sql, type SQL } from "drizzle-orm";
import { isLogPartition } from "../../log-stores";
import { auditEvents as logEvents } from "../../schema/audit-events";
import {
	auditDeliveryOutbox as coreOutbox,
	auditEvents as coreEvents,
} from "../../schema-pg/tables/access";
import { auditDeliveryBindings } from "../audit-delivery-context";

const outboxReaders = new WeakSet<object>();

/** Mark the dedicated client view used to read pending delivery. */
export function markAuditOutboxReader(db: object): void {
	outboxReaders.add(db);
}

export function coreAuditWriteTable(db: object) {
	return auditDeliveryBindings(db) ? coreOutbox : coreEvents;
}

/** The core outbox or ledger, or the audit log of a SQLite log partition. */
export function auditWriteTable(db: object) {
	return isLogPartition(db) ? logEvents : coreAuditWriteTable(db);
}

export function auditReadTable(db: object) {
	if (isLogPartition(db)) return logEvents;
	return outboxReaders.has(db) ? coreOutbox : coreEvents;
}

/** Exclude delivery bookkeeping from audit reader rows. */
export function auditReadColumns(db: object) {
	const {
		id,
		organizationId,
		actorId,
		actorType,
		action,
		resourceType,
		resourceId,
		metadata,
		ipAddress,
		userAgent,
		timestamp,
		traceId,
	} = auditReadTable(db);
	return {
		id,
		organizationId,
		actorId,
		actorType,
		action,
		resourceType,
		resourceId,
		metadata,
		ipAddress,
		userAgent,
		timestamp,
		traceId,
	};
}

// Raw INDEXED BY sources need SQL selections; keep every column decoder.
export function auditReadIndexedColumns(db: object, indexed: boolean) {
	const columns = auditReadColumns(db);
	if (!indexed) return columns;
	return Object.fromEntries(
		Object.entries(columns).map(([name, column]) => [
			name,
			is(column, Column) ? sql`${column}`.mapWith(column) : column,
		]),
	) as {
		[K in keyof typeof columns]: SQL<(typeof logEvents.$inferSelect)[K]>;
	};
}
