import { sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { auditDeliveryOutbox, auditEvents } from "../../schema/audit-events";
import {
	auditDeliveryOutbox as coreOutbox,
	auditEvents as coreEvents,
} from "../../schema-pg/core";
import { auditDeliveryBindings } from "../audit-delivery-context";

const outboxReaders = new WeakSet<object>();

/** Mark the dedicated client view used to read pending delivery. */
export function markAuditOutboxReader(db: object): void {
	outboxReaders.add(db);
}

export function coreAuditWriteTable(db: object) {
	return auditDeliveryBindings(db) ? coreOutbox : coreEvents;
}

export function auditWriteTable(db: object): typeof auditEvents {
	return auditDeliveryBindings(db)
		? (coreTable(db, auditDeliveryOutbox) as unknown as typeof auditEvents)
		: coreTable(db, auditEvents);
}

export function auditReadTable(db: object): typeof auditEvents {
	return outboxReaders.has(db)
		? (coreTable(db, auditDeliveryOutbox) as unknown as typeof auditEvents)
		: coreTable(db, auditEvents);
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
		traceId: traceId ?? sql<string | null>`NULL`.as("trace_id"),
	};
}
