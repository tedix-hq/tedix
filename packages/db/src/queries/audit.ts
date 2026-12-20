/**
 * Audit Event Query Helpers
 * CRUD operations for the audit_events table.
 */

import { Buffer } from "node:buffer";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { stableStringify } from "@tedix/api-contract/utils/stable-json";
import { and, desc, eq, gte, inArray, lte, lt, or, sql } from "drizzle-orm";
import {
	coreStore,
	indexedIdPredicates,
	jsonRead,
} from "../core-store/dialect";
import { coreTable } from "../core-store/client";
import type { DbClient } from "../client";
import type { DbQueryClient } from "../query-client";
import { getLogStores } from "../log-stores";
import { auditEvents } from "../schema/audit-events";
import {
	auditReadColumns,
	auditReadTable,
	auditWriteTable,
} from "./audit-delivery/tables";
import {
	readAuditStores,
	readProjectedAuditEventsByIds,
} from "./audit-delivery/read";
import { auditDeliveryBindings } from "./audit-delivery-context";
import { auditMetadataRefs } from "../schema/audit-metadata-refs";
import { chunkForBoundParams } from "../utils/batch";
import { toJsonValue } from "../utils/json";
import { MCP_TELEMETRY_ACTIONS } from "../utils/audit-telemetry";
import type {
	LogArchiveReadRequest,
	LogArchiveSource,
} from "../utils/log-archive";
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
	const copied = await readProjectedAuditEventsByIds(logs, ids);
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
	const [deleteFirst, ...deleteRest] = indexedIdPredicates(
		db,
		table.id,
		ids,
	).map((predicate) => db.delete(table).where(predicate));
	if (deleteFirst) {
		if (deleteRest.length) await db.batch([deleteFirst, ...deleteRest]);
		else await deleteFirst;
	}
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
>(db: DbQueryClient, rows: T[]): Promise<T[]> {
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
	db: DbQueryClient,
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
) {
	return queryAuditEvents(db, options, false);
}

/** Recent audit rows, ordered at D1's timestamp precision across stores. */
export async function readAuditDailyExportPage(
	db: DbClient,
	options: Pick<
		SearchAuditEventsOptions,
		"organizationId" | "startDate" | "endDate" | "cursor"
	> & {
		limit: number;
	},
) {
	return (await queryAuditEvents(db, options, true)).data;
}

async function readMatchingAuditArchiveRows(
	source: LogArchiveSource,
	request: Omit<LogArchiveReadRequest, "table" | "order">,
	matches: (row: typeof auditEvents.$inferSelect) => boolean,
): Promise<(typeof auditEvents.$inferSelect)[]> {
	const rows: (typeof auditEvents.$inferSelect)[] = [];
	let cursor = request.cursor;
	while (rows.length < request.limit) {
		const page = await source.readPage<typeof auditEvents.$inferSelect>({
			...request,
			table: "audit_events",
			order: "desc",
			cursor,
			// Small result pages can still contain long runs of non-matching rows.
			limit: Math.max(request.limit, 100),
		});
		for (const row of page.rows) {
			if (!matches(row)) continue;
			rows.push(row);
			if (rows.length === request.limit) return rows;
		}
		if (!page.hasMore) break;
		if (page.nextCursor === undefined || page.nextCursor === cursor)
			throw new Error("Audit archive page did not advance its cursor");
		cursor = page.nextCursor;
	}
	return rows;
}

async function queryAuditEvents(
	db: DbQueryClient,
	options: SearchAuditEventsOptions,
	dailyExport: boolean,
): Promise<{ data: (typeof auditEvents.$inferSelect)[]; total: number }> {
	const { organizationId, limit = 50, offset = 0 } = options;
	const pages = await readAuditStores(
		db,
		(store) =>
			queryAuditEvents(
				store,
				{
					...options,
					limit: limit + offset,
					offset: 0,
				},
				dailyExport,
			),
		{ from: options.startDate, to: options.endDate },
	);
	const archives = dailyExport ? [] : (getLogStores(db)?.archives ?? []);
	if (pages) {
		const archivePages = await Promise.all(
			archives.map((source) =>
				readMatchingAuditArchiveRows(
					source,
					{
						ownerId: organizationId,
						from: options.startDate,
						to: options.endDate,
						cursor: options.cursor
							? `${options.cursor.timestamp}\u0000${options.cursor.id}`
							: undefined,
						limit: limit + offset,
					},
					(row) =>
						(!options.actorId || row.actorId === options.actorId) &&
						(!options.actorType || row.actorType === options.actorType) &&
						(!options.action || row.action === options.action) &&
						(!options.resourceType ||
							row.resourceType === options.resourceType) &&
						(!options.resourceId || row.resourceId === options.resourceId),
				),
			),
		);
		const archiveTotal = archivePages.reduce(
			(sum, rows) => sum + rows.length,
			0,
		);
		return {
			data: mergeLogStoreRows(
				[...pages.map((page) => page.data), ...archivePages],
				{
					compare: dailyExport
						? (a, b) =>
								Math.floor(b.timestamp.getTime() / 1000) -
									Math.floor(a.timestamp.getTime() / 1000) ||
								Buffer.compare(Buffer.from(b.id), Buffer.from(a.id))
						: compareTimestampId("desc"),
					limit,
					offset,
				},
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
	// Delivery can move a pending Postgres row to D1, truncating its timestamp.
	// Page on whole seconds and use the same bytewise ID order in both stores.
	const exportFromPostgres = dailyExport && coreStore(db) === "postgres";
	const orderTimestamp = exportFromPostgres
		? sql`date_trunc('second', ${auditEvents.timestamp})`
		: auditEvents.timestamp;
	const postgresOrderId = sql`${auditEvents.id} COLLATE "C"`;
	const pageWhere = cursor
		? and(
				whereClause,
				or(
					lt(auditEvents.timestamp, new Date(cursor.timestamp)),
					and(
						exportFromPostgres
							? lt(
									auditEvents.timestamp,
									new Date(Date.parse(cursor.timestamp) + 1000),
								)
							: eq(auditEvents.timestamp, new Date(cursor.timestamp)),
						exportFromPostgres
							? lt(postgresOrderId, cursor.id)
							: lt(auditEvents.id, cursor.id),
					),
				),
			)
		: whereClause;

	const data = await db
		.select(auditReadColumns(db))
		.from(auditEvents)
		.where(pageWhere)
		.orderBy(
			desc(orderTimestamp),
			desc(exportFromPostgres ? postgresOrderId : auditEvents.id),
		)
		.limit(limit)
		.offset(offset);

	const total = dailyExport ? 0 : await db.$count(auditEvents, whereClause);

	return { data: await expandAuditMetadataRefs(db, data), total };
}

/**
 * Get audit events for a specific resource, optionally only the given actions
 * so frequent reads on the resource cannot push its changes past the limit.
 */
export async function getAuditEventsByResource(
	db: DbQueryClient,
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
			archives.map((source) =>
				readMatchingAuditArchiveRows(
					source,
					{ ownerId: organizationId, limit },
					(row) =>
						row.resourceType === resourceType &&
						row.resourceId === resourceId &&
						(!actions || actions.includes(row.action)),
				),
			),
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
