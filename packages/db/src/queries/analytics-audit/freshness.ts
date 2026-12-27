import { and, desc, eq, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { getLogStores } from "../../log-stores";
import { readAuditStores } from "../audit-delivery/read";
import {
	auditExpressions,
	auditWindowTime,
	withAuditMetadataRefs,
} from "./expressions";
import {
	auditMetadataNumber,
	auditMetadataText,
	readArchivedAuditRows,
} from "./archive";
import type {
	AnalyticsFreshnessCountsRow,
	AnalyticsLatestAuditRow,
} from "./rows";
import type { DbQueryClient } from "../../query-client";

/** Counting part of a period would report too few events. */
export class AuditPeriodTooLargeError extends Error {
	constructor() {
		super("This period holds too many archived audit events to count");
		this.name = "AuditPeriodTooLargeError";
	}
}

/** The same figures over rows that have left the logs databases. */
async function readArchivedAppFreshness(
	db: DbClient,
	input: Parameters<typeof getAnalyticsAppFreshness>[1],
) {
	const { rows, searchedSince } = await readArchivedAuditRows(db, {
		organizationId: input.organizationId,
		from: new Date(input.windowStartSeconds * 1000),
		to: new Date(input.windowEndSeconds * 1000),
		matches: (row) => auditMetadataText(row, "appId") === input.appId,
		limit: Infinity,
	});
	if (searchedSince) throw new AuditPeriodTooLargeError();
	const count = (action: string) =>
		rows.filter((row) => row.action === action).length;
	const latest = rows[0];
	return {
		countsRow: {
			totalEvents: rows.length,
			toolExecutions: count("mcp.tool.execute"),
			codeExecutions: count("mcp.code.execute"),
			toolErrors: count("mcp.tool.error"),
		},
		latestRow: latest && {
			action: latest.action,
			resourceId: latest.resourceId,
			timestamp: Math.floor(latest.timestamp.getTime() / 1000),
			durationMs: auditMetadataNumber(latest, "durationMs"),
			executionId: auditMetadataText(latest, "executionId"),
			traceId: auditMetadataText(latest, "traceId"),
			toolCount: auditMetadataNumber(latest, "toolCount"),
			namespaceCount: auditMetadataNumber(latest, "namespaceCount"),
		},
	};
}

export async function getAnalyticsAppFreshness(
	db: DbClient,
	input: {
		organizationId: string;
		appId: string;
		windowStartSeconds: number;
		windowEndSeconds: number;
	},
): Promise<{
	countsRow: AnalyticsFreshnessCountsRow | undefined;
	latestRow: AnalyticsLatestAuditRow | undefined;
}> {
	const [pages, archived] = await Promise.all([
		readAuditStores(
			db,
			(store) =>
				withAuditMetadataRefs((refs) =>
					readAnalyticsAppFreshness(
						store,
						input,
						refs,
						store !== getLogStores(db)?.main,
					),
				),
			{
				from: new Date(input.windowStartSeconds * 1000).toISOString(),
				to: new Date(input.windowEndSeconds * 1000).toISOString(),
				order: "logs-first",
			},
		),
		readArchivedAppFreshness(db, input),
	]);
	if (pages) {
		pages.push(archived);
		const countsRow: AnalyticsFreshnessCountsRow = {
			totalEvents: 0,
			toolExecutions: 0,
			codeExecutions: 0,
			toolErrors: 0,
		};
		for (const page of pages) {
			for (const key of Object.keys(
				countsRow,
			) as (keyof AnalyticsFreshnessCountsRow)[])
				countsRow[key] =
					Number(countsRow[key]) + Number(page.countsRow?.[key] ?? 0);
		}
		const latestRow = pages
			.flatMap((page) => (page.latestRow ? [page.latestRow] : []))
			.sort((a, b) => Number(b.timestamp) - Number(a.timestamp))[0];
		return { countsRow, latestRow };
	}
	return withAuditMetadataRefs((refs) =>
		readAnalyticsAppFreshness(db, input, refs),
	);
}

async function readAnalyticsAppFreshness(
	db: DbQueryClient,
	input: {
		organizationId: string;
		appId: string;
		windowStartSeconds: number;
		windowEndSeconds: number;
	},
	refs: boolean,
	includeTelemetry = true,
): Promise<{
	countsRow: AnalyticsFreshnessCountsRow | undefined;
	latestRow: AnalyticsLatestAuditRow | undefined;
}> {
	const {
		auditEvents,
		auditAppMatches,
		auditTimestamp,
		auditMetadataNumber,
		auditMetadata,
	} = auditExpressions(db);
	const appScope = and(
		eq(auditEvents.organizationId, input.organizationId),
		auditAppMatches(refs, input.appId),
	);
	const windowBounds = and(
		sql`${auditEvents.timestamp} >= ${auditWindowTime(db, input.windowStartSeconds)}`,
		sql`${auditEvents.timestamp} <= ${auditWindowTime(db, input.windowEndSeconds)}`,
	);
	const [countsRow] = await db
		.select({
			totalEvents: sql<number | null>`COUNT(*)`
				.mapWith(Number)
				.as("totalEvents"),
			toolExecutions: (includeTelemetry
				? sql<
						number | null
					>`SUM(CASE WHEN ${auditEvents.action} = 'mcp.tool.execute' THEN 1 ELSE 0 END)`
				: sql<number>`0`
			)
				.mapWith(Number)
				.as("toolExecutions"),
			codeExecutions: (includeTelemetry
				? sql<
						number | null
					>`SUM(CASE WHEN ${auditEvents.action} = 'mcp.code.execute' THEN 1 ELSE 0 END)`
				: sql<number>`0`
			)
				.mapWith(Number)
				.as("codeExecutions"),
			toolErrors: (includeTelemetry
				? sql<
						number | null
					>`SUM(CASE WHEN ${auditEvents.action} = 'mcp.tool.error' THEN 1 ELSE 0 END)`
				: sql<number>`0`
			)
				.mapWith(Number)
				.as("toolErrors"),
		})
		.from(auditEvents)
		.where(and(appScope, windowBounds));

	const [latestRow] = await db
		.select({
			action: auditEvents.action,
			resourceId: auditEvents.resourceId,
			timestamp: auditTimestamp.as("timestamp"),
			durationMs: auditMetadataNumber("durationMs"),
			executionId: auditMetadata("executionId"),
			traceId: auditMetadata("traceId"),
			toolCount: auditMetadataNumber("toolCount"),
			namespaceCount: auditMetadataNumber("namespaceCount"),
		})
		.from(auditEvents)
		.where(and(appScope, windowBounds))
		.orderBy(desc(auditEvents.timestamp))
		.limit(1);

	return { countsRow, latestRow };
}
