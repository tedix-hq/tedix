import { coreStore } from "../../core-store/dialect";
import {
	auditDeliveryOutbox as sqliteOutbox,
	auditEvents as sqliteEvents,
} from "../../schema/audit-events";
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

export function auditWriteTable(db: object) {
	if (coreStore(db) === "postgres") return coreAuditWriteTable(db);
	return auditDeliveryBindings(db) ? sqliteOutbox : sqliteEvents;
}

export function auditReadTable(db: object) {
	const pending = outboxReaders.has(db);
	if (coreStore(db) === "postgres") return pending ? coreOutbox : coreEvents;
	return pending ? sqliteOutbox : sqliteEvents;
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
