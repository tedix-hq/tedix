/**
 * Audit Event Query Helpers
 * CRUD operations for the audit_events table.
 */

import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { stableStringify } from "@tedix/api-contract/utils/stable-json";
import { and, desc, eq, gte, inArray, lte, lt, or } from "drizzle-orm";
import { anyIds, coreStore, jsonRead } from "../core-store/dialect";
import { coreTable } from "../core-store/client";
import { getLogStores, type DbClient } from "../client";
import { auditEvents } from "../schema/audit-events";
import {
	auditReadColumns,
	auditReadTable,
	auditWriteTable,
	readAuditStores,
} from "./audit-delivery";
import { auditDeliveryBindings } from "./audit-delivery-context";
import { auditMetadataRefs } from "../schema/audit-metadata-refs";
import { chunkForBoundParams } from "../utils/batch";
import { toJsonValue } from "../utils/json";
import { MCP_TELEMETRY_ACTIONS } from "../utils/audit-telemetry";
import { compareTimestampId, mergeLogStoreRows } from "../utils/log-store";

// ============================================================================
// Types
// ============================================================================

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

export interface SearchAuditEventsOptions {
	organizationId: string;
	actorId?: string;
	actorType?: AuditActorType;
	action?: string;
	resourceType?: string;
	resourceId?: string;
	startDate?: string;
	endDate?: string;
	limit?: number;
	offset?: number;
	cursor?: { timestamp: string; id: string };
}

// ============================================================================
// Queries
// ============================================================================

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

/**
 * The part of an audit row the logs copy can hold. The logs store keeps whole
 * seconds and derives trace_id from metadata, while a Postgres main store keeps
 * milliseconds and its own trace_id column, which the copy does not write.
 */
function copiedAuditFields({
	traceId: _traceId,
	timestamp,
	...row
}: typeof auditEvents.$inferSelect) {
	return toJsonValue({
		...row,
		timestamp: Math.floor(new Date(timestamp).getTime() / 1000),
	});
}

/** Keep atomic batch receipts in main until their complete log copy is verified. */
export async function moveRoutineAuditEventsToLogs(
	db: DbClient,
): Promise<number> {
	const logs = getLogStores(db)?.logs;
	if (!logs) return 0;
	const table = coreTable(db, auditEvents);
	// Separate action seeks keep old expiry receipts from starving approvals.
	// New receipts move first; spare capacity drains the historical backlog.
	const rows = (
		await Promise.all(
			["approval.approved", "interaction.expiry.run"].map((action) =>
				db
					.select()
					.from(table)
					.where(
						and(
							eq(table.action, action),
							action === "approval.approved"
								? or(
										eq(table.actorId, "policy"),
										eq(jsonRead(db, table.metadata, ["resolvedBy"]), "policy"),
										eq(
											jsonRead(db, table.metadata, ["resolverProvenance"]),
											"policy",
										),
									)
								: undefined,
						),
					)
					.orderBy(desc(table.timestamp))
					.limit(250),
			),
		)
	).flat();
	if (!rows.length) return 0;
	// 250 approvals per two-minute tick exceeds the observed ~34 rows/minute.
	// Copy before delete; a failed copy or interrupted drain is safe to replay.
	const [first, ...rest] = chunkForBoundParams(rows, 8).map((chunk) =>
		logs
			.insert(auditEvents)
			.values(chunk.map(({ traceId: _traceId, ...row }) => row))
			.onConflictDoNothing(),
	);
	if (first) await logs.batch([first, ...rest]);
	const ids = rows.map((row) => row.id);
	const copied = await logs
		.select()
		.from(auditEvents)
		.where(anyIds(logs, auditEvents.id, ids));
	const byId = new Map(copied.map((row) => [row.id, row]));
	for (const row of rows) {
		const copied = byId.get(row.id);
		if (
			!copied ||
			stableStringify(copiedAuditFields(row)) !==
				stableStringify(copiedAuditFields(copied))
		)
			throw new Error(`Routine audit log copy mismatch: ${row.id}`);
	}
	await db.delete(table).where(anyIds(db, table.id, ids));
	return rows.length;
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

export interface InsertMcpAuditEventsBatchResult {
	attemptedCount: number;
	insertedCount: number;
	deduplicatedCount: number;
}

/** Inline metadata avoids a dictionary read and up to two inserts per event. */
export async function insertMcpAuditEventsBatch(
	db: DbClient,
	events: InsertAuditEventParams[],
): Promise<InsertMcpAuditEventsBatchResult> {
	if (events.some((event) => !MCP_TELEMETRY_ACTIONS.has(event.action)))
		throw new Error("Only MCP execution telemetry may use the log batch");
	if (events.length === 0)
		return { attemptedCount: 0, insertedCount: 0, deduplicatedCount: 0 };
	const target =
		auditDeliveryBindings(db) && coreStore(db) === "d1"
			? db
			: (getLogStores(db)?.logs ?? db);
	const table = auditWriteTable(target);
	// Eleven bound columns per row; eight rows stay below D1's 100-param cap.
	// Ids are assigned before enqueue, so a queue redelivery or a fallback
	// rewrite conflicts on the primary key instead of duplicating the event.
	const [first, ...rest] = chunkForBoundParams(events, 8).map((chunk) =>
		target
			.insert(table)
			.values(
				chunk.map((event) => ({
					id: event.id ?? crypto.randomUUID(),
					organizationId: event.organizationId,
					actorId: event.actorId,
					actorType: event.actorType,
					action: event.action,
					resourceType: event.resourceType,
					resourceId: event.resourceId ?? null,
					metadata: compactAuditMetadata(event),
					ipAddress: event.ipAddress ?? null,
					userAgent: event.userAgent ?? null,
					timestamp: event.occurredAt ?? new Date(),
				})),
			)
			.onConflictDoNothing()
			.returning({ id: table.id }),
	);
	if (!first)
		return { attemptedCount: 0, insertedCount: 0, deduplicatedCount: 0 };
	const results = await target.batch([first, ...rest]);
	const insertedCount = results.reduce((sum, rows) => sum + rows.length, 0);
	const attemptedCount = events.length;
	return {
		attemptedCount,
		insertedCount,
		deduplicatedCount: Math.max(0, attemptedCount - insertedCount),
	};
}

/**
 * MCP telemetry (`mcp.*`) carries about 98% of audit metadata bytes, in rows of
 * about 500 bytes, and most of them repeat two identifiers: `subjectUserId`
 * equal to the row's actor and `tediId` equal to `agentTediId`. New `mcp.*`
 * rows store a flag in place of the copy; `expandAuditMetadata` and the
 * analytics projections restore it. Other actions are stored as given, since
 * their readers take metadata straight from the row.
 */
const AUDIT_SUBJECT_IS_ACTOR = "subjectIsActor";
const AUDIT_TEDI_IS_AGENT = "tediIsAgent";
const AUDIT_METADATA_REFS = "_r";

function compactAuditMetadata(
	event: InsertAuditEventParams,
): Record<string, JsonValue> | null {
	if (!event.metadata) return null;
	const metadata = { ...event.metadata };
	if (metadata.oauthClientId === metadata.clientId)
		delete metadata.oauthClientId;
	if (!event.action.startsWith("mcp.")) return metadata;
	if (
		metadata.subjectUserId === event.actorId &&
		metadata[AUDIT_SUBJECT_IS_ACTOR] === undefined
	) {
		delete metadata.subjectUserId;
		metadata[AUDIT_SUBJECT_IS_ACTOR] = true;
	}
	if (
		typeof metadata.tediId === "string" &&
		metadata.tediId === metadata.agentTediId &&
		metadata[AUDIT_TEDI_IS_AGENT] === undefined
	) {
		delete metadata.tediId;
		metadata[AUDIT_TEDI_IS_AGENT] = true;
	}
	return metadata;
}

/** The metadata as it was written, before `compactAuditMetadata`. */
function expandAuditMetadata<
	T extends { actorId: string; metadata: Record<string, JsonValue> | null },
>(row: T): T {
	const metadata = row.metadata;
	if (
		!metadata ||
		(metadata[AUDIT_SUBJECT_IS_ACTOR] !== true &&
			metadata[AUDIT_TEDI_IS_AGENT] !== true)
	)
		return row;
	const expanded = { ...metadata };
	if (expanded[AUDIT_SUBJECT_IS_ACTOR] === true) {
		delete expanded[AUDIT_SUBJECT_IS_ACTOR];
		expanded.subjectUserId = row.actorId;
	}
	if (expanded[AUDIT_TEDI_IS_AGENT] === true) {
		delete expanded[AUDIT_TEDI_IS_AGENT];
		if (expanded.agentTediId !== undefined)
			expanded.tediId = expanded.agentTediId;
	}
	return { ...row, metadata: expanded };
}

async function expandAuditMetadataRefs<
	T extends {
		organizationId: string;
		actorId: string;
		metadata: Record<string, JsonValue> | null;
	},
>(db: DbClient, rows: T[]): Promise<T[]> {
	const refs = [
		...new Set(
			rows.flatMap((row) => {
				const metadata = row.metadata;
				if (!metadata) return [];
				const metadataRefs = metadata[AUDIT_METADATA_REFS];
				if (
					typeof metadataRefs !== "object" ||
					metadataRefs === null ||
					Array.isArray(metadataRefs)
				)
					return [];
				return [metadataRefs.a, metadataRefs.c].filter(
					(value): value is string => typeof value === "string",
				);
			}),
		),
	];
	if (refs.length === 0) return rows.map(expandAuditMetadata);
	const values = new Map<string, string>();
	for (const chunk of chunkForBoundParams(refs, 50)) {
		const mappings = await db
			.select()
			.from(auditMetadataRefs)
			.where(inArray(auditMetadataRefs.ref, chunk));
		for (const mapping of mappings)
			values.set(`${mapping.organizationId}\0${mapping.ref}`, mapping.value);
	}
	return rows.map((row) => {
		if (!row.metadata) return expandAuditMetadata(row);
		const metadata = { ...row.metadata };
		const metadataRefs = metadata[AUDIT_METADATA_REFS];
		if (
			typeof metadataRefs !== "object" ||
			metadataRefs === null ||
			Array.isArray(metadataRefs)
		)
			return expandAuditMetadata(row);
		for (const [refKey, key] of [
			["a", "appId"],
			["c", "clientId"],
		] as const) {
			const ref = metadataRefs[refKey];
			if (typeof ref !== "string") continue;
			const value = values.get(`${row.organizationId}\0${ref}`);
			if (value === undefined)
				throw new Error(`Missing audit metadata reference: ${ref}`);
			metadata[key] = value;
		}
		delete metadata[AUDIT_METADATA_REFS];
		return expandAuditMetadata({ ...row, metadata });
	});
}

/** Unexecuted audit insert, for `db.batch()` composition. */
export function buildInsertAuditEventStatement(
	db: DbClient,
	event: InsertAuditEventParams,
) {
	const id = event.id ?? crypto.randomUUID();
	const metadata = compactAuditMetadata(event);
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

/**
 * Search audit events with optional filters and pagination.
 */
export async function searchAuditEvents(
	db: DbClient,
	options: SearchAuditEventsOptions,
): Promise<{ data: (typeof auditEvents.$inferSelect)[]; total: number }> {
	const { organizationId, limit = 50, offset = 0 } = options;
	const pages = await readAuditStores(
		db,
		(store) =>
			searchAuditEvents(store, {
				...options,
				limit: limit + offset,
				offset: 0,
			}),
		{ from: options.startDate, to: options.endDate },
	);
	const archives = getLogStores(db)?.archives ?? [];
	if (pages) {
		const archivePages = await Promise.all(
			archives.map(async (source) => {
				const page = await source.readPage<typeof auditEvents.$inferSelect>({
					table: "audit_events",
					ownerId: organizationId,
					from: options.startDate,
					to: options.endDate,
					cursor: options.cursor
						? `${options.cursor.timestamp}\u0000${options.cursor.id}`
						: undefined,
					limit: limit + offset,
					order: "desc",
				});
				return page.rows.filter(
					(row) =>
						(!options.actorId || row.actorId === options.actorId) &&
						(!options.actorType || row.actorType === options.actorType) &&
						(!options.action || row.action === options.action) &&
						(!options.resourceType ||
							row.resourceType === options.resourceType) &&
						(!options.resourceId || row.resourceId === options.resourceId),
				);
			}),
		);
		const archiveTotal = archivePages.reduce(
			(sum, rows) => sum + rows.length,
			0,
		);
		return {
			data: mergeLogStoreRows(
				[...pages.map((page) => page.data), ...archivePages],
				{ compare: compareTimestampId("desc"), limit, offset },
			),
			total:
				pages.reduce((total, page) => total + page.total, 0) + archiveTotal,
		};
	}

	const auditEvents = auditReadTable(db);
	const conditions = [eq(auditEvents.organizationId, organizationId)];

	if (options.actorId)
		conditions.push(eq(auditEvents.actorId, options.actorId));
	if (options.actorType)
		conditions.push(eq(auditEvents.actorType, options.actorType));
	if (options.action) conditions.push(eq(auditEvents.action, options.action));
	if (options.resourceType)
		conditions.push(eq(auditEvents.resourceType, options.resourceType));
	if (options.resourceId)
		conditions.push(eq(auditEvents.resourceId, options.resourceId));
	if (options.startDate)
		conditions.push(gte(auditEvents.timestamp, new Date(options.startDate)));
	if (options.endDate)
		conditions.push(lte(auditEvents.timestamp, new Date(options.endDate)));

	const whereClause = and(...conditions);
	const cursor = options.cursor;
	const pageWhere = cursor
		? and(
				whereClause,
				or(
					lt(auditEvents.timestamp, new Date(cursor.timestamp)),
					and(
						eq(auditEvents.timestamp, new Date(cursor.timestamp)),
						lt(auditEvents.id, cursor.id),
					),
				),
			)
		: whereClause;

	const data = await db
		.select(auditReadColumns(db))
		.from(auditEvents)
		.where(pageWhere)
		.orderBy(desc(auditEvents.timestamp), desc(auditEvents.id))
		.limit(limit)
		.offset(offset);

	const total = await db.$count(auditEvents, whereClause);

	return { data: await expandAuditMetadataRefs(db, data), total };
}

/**
 * Get audit events for a specific resource, optionally only the given actions
 * so frequent reads on the resource cannot push its changes past the limit.
 */
export async function getAuditEventsByResource(
	db: DbClient,
	organizationId: string,
	resourceType: string,
	resourceId: string,
	limit = 100,
	actions?: readonly string[],
): Promise<(typeof auditEvents.$inferSelect)[]> {
	if (actions?.length === 0) return [];
	const pages = await readAuditStores(db, (store) =>
		getAuditEventsByResource(
			store,
			organizationId,
			resourceType,
			resourceId,
			limit,
			actions,
		),
	);
	const archives = getLogStores(db)?.archives ?? [];
	if (pages) {
		const archivePages = await Promise.all(
			archives.map(async (source) => {
				const page = await source.readPage<typeof auditEvents.$inferSelect>({
					table: "audit_events",
					ownerId: organizationId,
					limit,
					order: "desc",
				});
				return page.rows.filter(
					(row) =>
						row.resourceType === resourceType &&
						row.resourceId === resourceId &&
						(!actions || actions.includes(row.action)),
				);
			}),
		);
		return mergeLogStoreRows([...pages, ...archivePages], {
			compare: compareTimestampId("desc"),
			limit,
		});
	}
	const auditEvents = auditReadTable(db);
	const rows = await db
		.select(auditReadColumns(db))
		.from(auditEvents)
		.where(
			and(
				eq(auditEvents.organizationId, organizationId),
				eq(auditEvents.resourceType, resourceType),
				eq(auditEvents.resourceId, resourceId),
				// bound-params: the audit contract caps actions at 20
				actions ? inArray(auditEvents.action, [...actions]) : undefined,
			),
		)
		.orderBy(desc(auditEvents.timestamp), desc(auditEvents.id))
		.limit(limit);
	return expandAuditMetadataRefs(db, rows);
}
