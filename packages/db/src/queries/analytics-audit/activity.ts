import { retryLogRead } from "../../utils/retry-log-read";
import { and, desc, sql } from "drizzle-orm";
import { readAuditStores } from "../audit-delivery/read";
import {
	auditExpressions,
	auditWindowTime,
	withAuditMetadataRefs,
} from "./expressions";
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
