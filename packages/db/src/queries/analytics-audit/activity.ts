import { retryLogRead } from "../../utils/retry-log-read";
import { and, desc, sql } from "drizzle-orm";
import { readAuditStores } from "../audit-delivery/read";
import {
	auditExpressions,
	auditWindowTime,
	withAuditMetadataRefs,
} from "./expressions";
import {
	auditIdSearchStart,
	auditMetadataText,
	readArchivedAuditRows,
	toAuditActivityRow,
} from "./archive";
import type { AnalyticsAuditActivityRow } from "./rows";
import type { DbQueryClient } from "../../query-client";

export async function listRecentAnalyticsAuditActivity(
	db: DbQueryClient,
	input: {
		organizationId?: string;
		appId?: string;
		actorId?: string;
		limit: number;
	},
): Promise<AnalyticsAuditActivityRow[]> {
	const { dialect, auditEvents, auditActivityFields, optionalActivityScope } =
		auditExpressions(db);
	const pages = await readAuditStores(
		db,
		(store) => listRecentAnalyticsAuditActivity(store, input),
		{ order: "logs-first" },
	);
	if (pages) {
		const rows = pages
			.flat()
			.sort((a, b) => -(Number(a.timestamp) - Number(b.timestamp)));
		return rows.slice(0, input.limit);
	}
	return retryLogRead(db, () =>
		withAuditMetadataRefs((refs) =>
			db
				.select(auditActivityFields(refs))
				.from(auditEvents)
				.where(
					and(
						dialect.like(auditEvents.action, "mcp.%"),
						...optionalActivityScope(refs, input),
					),
				)
				.orderBy(desc(auditEvents.timestamp))
				.limit(input.limit),
		),
	);
}

export async function listAnalyticsAuditActivityWindow(
	db: DbQueryClient,
	input: {
		organizationId?: string;
		appId?: string;
		actorId?: string;
		startSeconds: number;
		endSeconds: number;
		limit: number;
	},
): Promise<AnalyticsAuditActivityRow[]> {
	const { dialect, auditEvents, auditActivityFields, optionalActivityScope } =
		auditExpressions(db);
	const pages = await readAuditStores(
		db,
		(store) => listAnalyticsAuditActivityWindow(store, input),
		{
			from: new Date(input.startSeconds * 1000).toISOString(),
			to: new Date(input.endSeconds * 1000).toISOString(),
			order: "logs-first",
		},
	);
	if (pages) {
		const rows = pages
			.flat()
			.sort((a, b) => -(Number(a.timestamp) - Number(b.timestamp)));
		return rows.slice(0, input.limit);
	}
	return retryLogRead(db, () =>
		withAuditMetadataRefs((refs) =>
			db
				.select(auditActivityFields(refs))
				.from(auditEvents)
				.where(
					and(
						dialect.like(auditEvents.action, "mcp.%"),
						sql`${auditEvents.timestamp} >= ${auditWindowTime(db, input.startSeconds)}`,
						sql`${auditEvents.timestamp} <= ${auditWindowTime(db, input.endSeconds)}`,
						...optionalActivityScope(refs, input),
					),
				)
				.orderBy(desc(auditEvents.timestamp))
				.limit(input.limit),
		),
	);
}

/**
 * MCP activity newest first, continued in the log archive once the databases
 * run out. `searchedSince` is set when older matches were not looked for.
 */
export async function readAnalyticsAuditActivityHistory(
	db: DbQueryClient,
	input: {
		organizationId?: string;
		appId?: string;
		actorId?: string;
		window?: { startSeconds: number; endSeconds: number };
		limit: number;
	},
): Promise<{
	rows: AnalyticsAuditActivityRow[];
	searchedSince: string | null;
}> {
	const { window, ...scope } = input;
	const { organizationId, appId, actorId, limit } = scope;
	const stored = window
		? await listAnalyticsAuditActivityWindow(db, { ...scope, ...window })
		: await listRecentAnalyticsAuditActivity(db, scope);
	// The archive is kept per organization; a cross-organization read ends here.
	if (!organizationId)
		return {
			rows: stored,
			searchedSince:
				stored.length < limit ? await auditIdSearchStart(db) : null,
		};
	// A full page only needs archived rows newer than its oldest one.
	const startSeconds =
		stored.length >= limit
			? Number(stored.at(-1)!.timestamp)
			: window?.startSeconds;
	const archived = await readArchivedAuditRows(db, {
		organizationId,
		from:
			startSeconds === undefined ? undefined : new Date(startSeconds * 1000),
		to: window && new Date(window.endSeconds * 1000),
		filters: actorId ? { actor_id: { in: [actorId] } } : undefined,
		matches: (row) =>
			row.action.startsWith("mcp.") &&
			(!appId || auditMetadataText(row, "appId") === appId),
		limit,
	});
	return {
		rows: [...stored, ...archived.rows.map(toAuditActivityRow)]
			.sort((a, b) => Number(b.timestamp) - Number(a.timestamp))
			.slice(0, limit),
		searchedSince: archived.searchedSince,
	};
}
