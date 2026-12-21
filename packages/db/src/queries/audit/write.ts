import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { DbClient } from "../../client";
import { coreStore } from "../../core-store/dialect";
import { getLogStores } from "../../log-stores";
import type { DbQueryClient } from "../../query-client";
import { MCP_TELEMETRY_ACTIONS } from "../../utils/audit-telemetry";
import { auditDeliveryBindings } from "../audit-delivery-context";
import { auditWriteTable } from "../audit-delivery/tables";
import { compactAuditMetadata } from "./metadata";

export type AuditActorType =
	| "user"
	| "service"
	| "tedi"
	| "m2m"
	| "api_key"
	| "anonymous"
	| "external_agent"
	// Tenant control-plane actor (Kernel direct tool calls). TS-type only;
	// the audit_events.actor_type D1 column is plain text — no schema change.
	| "kernel";

export interface InsertAuditEventParams {
	id?: string;
	organizationId: string;
	actorId: string;
	actorType: AuditActorType;
	action: string;
	resourceType: string;
	resourceId?: string | null;
	metadata?: Record<string, JsonValue> | null;
	ipAddress?: string | null;
	userAgent?: string | null;
	/**
	 * Treat a primary-key collision as success instead of throwing.
	 *
	 * Only meaningful with a DETERMINISTIC `id` — it turns the PK into an
	 * idempotency key, so re-delivering the same event is a no-op rather than a
	 * duplicate row. Opt-in: with the default random id a collision means the
	 * UUID space broke, and swallowing that would hide a real fault.
	 */
	ignoreDuplicates?: boolean;
	/**
	 * When the event actually happened. Defaults to now, which is right for
	 * events Tedix itself emits, but NOT for ingested ones: the Descope audit
	 * webhook is explicitly throttled and non-real-time, so stamping receipt
	 * time misdates every row. Descope only retains 30 days, so this table is
	 * the archive of record and the drift is permanent.
	 */
	occurredAt?: Date;
}

/**
 * Insert a single audit event.
 *
 * D1 entrypoints queue delivery to the organization store and read projection.
 * Standalone clients keep their configured local audit store.
 */
export async function insertAuditEvent(
	db: DbClient,
	event: InsertAuditEventParams,
): Promise<string> {
	// High-volume routine receipts skip the outbox on Postgres and land in
	// LOGS_DB directly; D1 keeps queueing everything for the organization log.
	const routine =
		MCP_TELEMETRY_ACTIONS.has(event.action) ||
		event.action === "interaction.expiry.run" ||
		(event.action === "approval.approved" &&
			(event.actorId === "policy" ||
				event.metadata?.resolvedBy === "policy" ||
				event.metadata?.resolverProvenance === "policy"));
	const target =
		auditDeliveryBindings(db) && coreStore(db) === "d1"
			? db
			: routine
				? (getLogStores(db)?.logs ?? db)
				: db;
	// Keep attribution inline: a dictionary lookup must not block the audit write.
	const { id, statement } = buildInsertAuditEventStatement(target, event);
	await statement;
	return id;
}

/** Insert several main-database audit events in one D1 batch. */
export async function insertAuditEventsBatch(
	db: DbClient,
	events: InsertAuditEventParams[],
): Promise<void> {
	const [first, ...rest] = events.map(
		(event) => buildInsertAuditEventStatement(db, event).statement,
	);
	if (!first) return;
	await db.batch([first, ...rest]);
}

/** Unexecuted audit insert, for `db.batch()` composition. */
export function buildInsertAuditEventStatement(
	db: DbQueryClient,
	event: InsertAuditEventParams,
) {
	const id = event.id ?? crypto.randomUUID();
	const metadata = compactAuditMetadata(
		event.action,
		event.actorId,
		event.metadata,
	);
	const row = {
		id,
		organizationId: event.organizationId,
		actorId: event.actorId,
		actorType: event.actorType,
		action: event.action,
		resourceType: event.resourceType,
		resourceId: event.resourceId ?? null,
		metadata,
		ipAddress: event.ipAddress ?? null,
		userAgent: event.userAgent ?? null,
		timestamp: event.occurredAt ?? new Date(),
		...(auditDeliveryBindings(db)
			? { ignoreDuplicates: event.ignoreDuplicates ?? false }
			: {}),
	};
	const insert = db.insert(auditWriteTable(db)).values(row);
	// DO NOTHING, never DO UPDATE: an audit row is evidence, so a redelivery must
	// not be able to rewrite what was already recorded.
	return {
		id,
		statement: event.ignoreDuplicates ? insert.onConflictDoNothing() : insert,
	};
}
