import { Buffer } from "node:buffer";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import {
	and,
	count,
	desc,
	eq,
	gte,
	inArray,
	lte,
	lt,
	or,
	sql,
} from "drizzle-orm";
import type { DbClient } from "../../client";
import { getLogStores, isLogPartition } from "../../log-stores";
import type { DbQueryClient } from "../../query-client";
import type { auditEvents } from "../../schema/audit-events";
import { auditSqlFor } from "../analytics-audit/store-sql";
import { chunkForBoundParams } from "../../utils/batch";
import type { LogArchiveFilters } from "../../utils/log-archive";
import { compareTimestampId, mergeLogStoreRows } from "../../utils/log-store";
import { readAuditStores } from "../audit-delivery/read";
import {
	auditReadIndexedColumns,
	auditReadTable,
} from "../audit-delivery/tables";
import { expandAuditMetadata } from "./metadata";
import type { AuditActorType } from "./write";

import { auditFilterCandidates } from "./filter-plan";
import { retryLogRead } from "../../utils/retry-log-read";

const AUDIT_METADATA_REFS = "_r";

export interface SearchAuditEventsOptions {
	organizationId: string;
	/** Skip unbounded totals for interactive pages and exports. */
	withTotal?: boolean;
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
	const { auditMetadataRefs } = auditSqlFor(db);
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

/**
 * Search audit events with optional filters and pagination.
 */
export async function searchAuditEvents(
	db: DbClient,
	options: SearchAuditEventsOptions,
) {
	return queryAuditEvents(db, options, false);
}

/** Recent audit rows, ordered at the partitions' whole-second precision. */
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

/** Archive filters for the given physical columns; undefined ones do not filter. */
function auditArchiveFilters(
	columns: Record<string, string | readonly string[] | undefined>,
): LogArchiveFilters {
	return Object.fromEntries(
		Object.entries(columns).flatMap(([column, value]) =>
			value === undefined ? [] : [[column, { in: [value].flat() }]],
		),
	);
}

async function queryAuditEvents(
	db: DbQueryClient,
	options: SearchAuditEventsOptions,
	dailyExport: boolean,
): Promise<{
	data: (typeof auditEvents.$inferSelect)[];
	total: number | null;
}> {
	return dailyExport || options.withTotal === false
		? retryLogRead(db, () => queryAuditEventsOnce(db, options, dailyExport))
		: queryAuditEventsOnce(db, options, dailyExport);
}

async function queryAuditEventsOnce(
	db: DbQueryClient,
	options: SearchAuditEventsOptions,
	dailyExport: boolean,
): Promise<{
	data: (typeof auditEvents.$inferSelect)[];
	total: number | null;
}> {
	const { organizationId, limit = 50, offset = 0 } = options;
	const withTotal = !dailyExport && options.withTotal !== false;
	const startMs = options.startDate ? Date.parse(options.startDate) : NaN;
	const endMs = options.endDate ? Date.parse(options.endDate) : NaN;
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
		{
			// Log partitions store whole seconds, so the directory must include both partial seconds.
			from:
				!dailyExport && Number.isFinite(startMs)
					? new Date(Math.floor(startMs / 1000) * 1000).toISOString()
					: options.startDate,
			to:
				!dailyExport && Number.isFinite(endMs)
					? new Date(Math.floor(endMs / 1000) * 1000 + 999).toISOString()
					: options.endDate,
			cachedRangesOnly: dailyExport ? undefined : "no-refresh",
		},
	);
	const archives = getLogStores(db)?.archives ?? [];
	if (pages) {
		const archivePages = await Promise.all(
			archives.map((source) =>
				source.readPage<typeof auditEvents.$inferSelect>({
					table: "audit_events",
					ownerId: organizationId,
					order: "desc",
					binaryIdOrder: dailyExport,
					filters: auditArchiveFilters({
						actor_id: options.actorId || undefined,
						actor_type: options.actorType || undefined,
						action: options.action || undefined,
						resource_type: options.resourceType || undefined,
						resource_id: options.resourceId || undefined,
					}),
					withTotal,
					from: options.startDate,
					// A whole-second end still includes that second's rows, also at a
					// month's start, where the archive's own upper bound is exclusive.
					to:
						endMs % 1000 === 0
							? new Date(endMs + 1).toISOString()
							: options.endDate,
					cursor: options.cursor
						? `${options.cursor.timestamp}\u0000${options.cursor.id}`
						: undefined,
					limit: limit + offset,
				}),
			),
		);
		const archiveTotal = archivePages.reduce(
			(sum, page) => sum + (page.total ?? 0),
			0,
		);
		return {
			data: mergeLogStoreRows(
				[
					...pages.map((page) => page.data),
					...archivePages.map((page) => page.rows),
				],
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
				withTotal &&
				pages.every((page) => page.total !== null) &&
				archivePages.every((page) => page.total !== undefined)
					? pages.reduce((total, page) => total + (page.total ?? 0), 0) +
						archiveTotal
					: null,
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

	const candidates = await auditFilterCandidates(db, {
		...options,
		actions: options.action ? [options.action] : undefined,
	});
	const whereClause = and(...conditions, candidates?.condition);
	const cursor = options.cursor;
	// Delivery can move a pending core row to a partition, truncating its timestamp.
	// Page on whole seconds and use the same bytewise ID order in both stores.
	const exportFromPostgres = dailyExport && !isLogPartition(db);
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

	const page = db
		.select(auditReadIndexedColumns(db, !!candidates))
		.from(candidates?.table(pageWhere, limit + offset) ?? auditEvents)
		.where(candidates?.filtered ? undefined : pageWhere)
		.orderBy(
			desc(orderTimestamp),
			desc(exportFromPostgres ? postgresOrderId : auditEvents.id),
		)
		.limit(limit)
		.offset(offset);

	// Interactive pages do not count. Other callers may count up to this many
	// matching rows; above the cap return unknown, not an exact capped count.
	const countLimit = 1000;
	const boundedRows = db
		.select({
			id: candidates ? sql<string>`${auditEvents.id}`.as("id") : auditEvents.id,
		})
		.from(candidates?.table(whereClause, countLimit + 1) ?? auditEvents)
		.where(candidates?.filtered ? undefined : whereClause)
		.limit(countLimit + 1)
		.as("bounded_audit_count");
	const totalQuery = db
		.select({ total: count().as("total") })
		.from(boundedRows);
	if (withTotal && isLogPartition(db)) {
		const [data, totals] = await db.batch([page, totalQuery]);
		return {
			data: await expandAuditMetadataRefs(db, data),
			total: totals[0]!.total <= countLimit ? totals[0]!.total : null,
		};
	}
	const data = await page;
	const counted = withTotal ? (await totalQuery)[0]!.total : null;
	const total = counted !== null && counted <= countLimit ? counted : null;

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
				source.readPage<typeof auditEvents.$inferSelect>({
					table: "audit_events",
					ownerId: organizationId,
					order: "desc",
					filters: auditArchiveFilters({
						resource_type: resourceType,
						resource_id: resourceId,
						action: actions,
					}),
					limit,
				}),
			),
		);
		return mergeLogStoreRows(
			[...pages, ...archivePages.map((page) => page.rows)],
			{
				compare: compareTimestampId("desc"),
				limit,
			},
		);
	}
	const auditEvents = auditReadTable(db);
	const candidates = await auditFilterCandidates(db, {
		organizationId,
		resourceType,
		resourceId,
		actions,
	});
	const resourceWhere = and(
		eq(auditEvents.organizationId, organizationId),
		eq(auditEvents.resourceType, resourceType),
		eq(auditEvents.resourceId, resourceId),
		// bound-params: the audit contract caps actions at 20.
		actions ? inArray(auditEvents.action, [...actions]) : undefined,
		candidates?.condition,
	);
	const rows = await db
		.select(auditReadIndexedColumns(db, !!candidates))
		.from(candidates?.table(resourceWhere, limit) ?? auditEvents)
		.where(resourceWhere)
		.orderBy(desc(auditEvents.timestamp), desc(auditEvents.id))
		.limit(limit);
	return expandAuditMetadataRefs(db, rows);
}
