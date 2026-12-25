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
import type {
	LogArchiveReadRequest,
	LogArchiveSource,
} from "../../utils/log-archive";
import { compareTimestampId, mergeLogStoreRows } from "../../utils/log-store";
import { readAuditStores } from "../audit-delivery/read";
import { auditReadColumns, auditReadTable } from "../audit-delivery/tables";
import { expandAuditMetadata } from "./metadata";
import type { AuditActorType } from "./write";

const AUDIT_METADATA_REFS = "_r";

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

async function readMatchingAuditArchiveRows(
	source: LogArchiveSource,
	request: Omit<LogArchiveReadRequest, "table" | "order">,
	matches: (row: typeof auditEvents.$inferSelect) => boolean,
) {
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
		if (request.auditSearch && page.total !== undefined)
			return { rows: page.rows.slice(0, request.limit), total: page.total };
		for (const row of page.rows) {
			if (!matches(row)) continue;
			rows.push(row);
			if (rows.length === request.limit) return { rows, total: rows.length };
		}
		if (!page.hasMore) break;
		if (page.nextCursor === undefined || page.nextCursor === cursor)
			throw new Error("Audit archive page did not advance its cursor");
		cursor = page.nextCursor;
	}
	return { rows, total: rows.length };
}

async function queryAuditEvents(
	db: DbQueryClient,
	options: SearchAuditEventsOptions,
	dailyExport: boolean,
): Promise<{ data: (typeof auditEvents.$inferSelect)[]; total: number }> {
	const { organizationId, limit = 50, offset = 0 } = options;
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
				readMatchingAuditArchiveRows(
					source,
					{
						ownerId: organizationId,
						binaryIdOrder: dailyExport,
						auditSearch: dailyExport
							? undefined
							: {
									actor_id: options.actorId,
									actor_type: options.actorType,
									action: options.action,
									resource_type: options.resourceType,
									resource_id: options.resourceId,
								},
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
			(sum, page) => sum + page.total,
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
		.select(auditReadColumns(db))
		.from(auditEvents)
		.where(pageWhere)
		.orderBy(
			desc(orderTimestamp),
			desc(exportFromPostgres ? postgresOrderId : auditEvents.id),
		)
		.limit(limit)
		.offset(offset);

	if (!dailyExport && isLogPartition(db)) {
		// Keep the page and its unpaginated count in one call per partition.
		const [data, totals] = await db.batch([
			page,
			db
				.select({ total: count().as("total") })
				.from(auditEvents)
				.where(whereClause),
		]);
		return {
			data: await expandAuditMetadataRefs(db, data),
			total: totals[0]!.total,
		};
	}
	const data = await page;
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
		return mergeLogStoreRows(
			[...pages, ...archivePages.map((page) => page.rows)],
			{
				compare: compareTimestampId("desc"),
				limit,
			},
		);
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
