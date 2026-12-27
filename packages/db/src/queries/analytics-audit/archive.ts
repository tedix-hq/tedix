/**
 * Audit history that has left the bound logs databases. Archive files are
 * indexed by actor, action and resource, not by app or trace, so a read that
 * needs those has to look at the rows. Each answer looks at a bounded number
 * and says how far back it got, instead of passing off a shorter list as all.
 */
import { getLogStores } from "../../log-stores";
import type { DbQueryClient } from "../../query-client";
import type { auditEvents } from "../../schema/audit-events";
import type { LogArchiveFilters } from "../../utils/log-archive";
import { readLogPartition } from "../log-partitions";
import type { AnalyticsAuditActivityRow } from "./rows";

type ArchivedAuditRow = typeof auditEvents.$inferSelect;

/** Rows one answer may look at: one to three archive files. */
const SCAN_ROWS = 5000;

export interface ArchivedAuditPage {
	rows: ArchivedAuditRow[];
	/** Set when the read stopped early: older matches were not looked for. */
	searchedSince: string | null;
}

/** Newest matching archived rows of one organization, within `SCAN_ROWS`. */
export async function readArchivedAuditRows(
	db: object,
	input: {
		organizationId: string;
		/** Inclusive bounds. */
		from?: Date;
		to?: Date;
		filters?: LogArchiveFilters;
		matches?: (row: ArchivedAuditRow) => boolean;
		limit: number;
	},
): Promise<ArchivedAuditPage> {
	const { matches = () => true } = input;
	const pages = await Promise.all(
		(getLogStores(db)?.archives ?? []).map(async (source) => {
			const page = await source.readPage<ArchivedAuditRow>({
				table: "audit_events",
				ownerId: input.organizationId,
				order: "desc",
				from: input.from?.toISOString(),
				// The archive excludes a month that starts at its upper bound.
				to: input.to && new Date(input.to.getTime() + 1).toISOString(),
				filters: input.filters,
				limit: input.matches ? SCAN_ROWS : input.limit,
			});
			const rows = page.rows.filter(matches).slice(0, input.limit);
			const last = page.rows.at(-1);
			return {
				rows,
				searchedSince:
					page.hasMore && last && rows.length < input.limit
						? last.timestamp.toISOString()
						: null,
			};
		}),
	);
	return {
		rows: pages.flatMap((page) => page.rows),
		searchedSince:
			pages
				.flatMap((page) => page.searchedSince ?? [])
				.sort()
				.at(-1) ?? null,
	};
}

/**
 * Start of the oldest bound logs database. Reads by execution or trace ID look
 * no further back, because the archive has no index for either.
 */
export async function auditIdSearchStart(
	db: DbQueryClient,
): Promise<string | null> {
	const partitions = await Promise.all(
		(getLogStores(db)?.partitions ?? []).map(({ db: store }) =>
			readLogPartition(store),
		),
	).catch(() => []); // Only a hint: the answer itself does not depend on it.
	return (
		partitions
			.flatMap((partition) => partition?.fromTs ?? [])
			.sort((a, b) => Date.parse(a) - Date.parse(b))[0] ?? null
	);
}

export function auditMetadataText(
	row: ArchivedAuditRow,
	key: string,
): string | null {
	const value = row.metadata?.[key];
	return typeof value === "string" ? value : null;
}

export function auditMetadataNumber(
	row: ArchivedAuditRow,
	key: string,
): number | null {
	const value = row.metadata?.[key];
	return typeof value === "number" ? value : null;
}

/** An archived row as the activity statements return a stored one. */
export function toAuditActivityRow(
	row: ArchivedAuditRow,
): AnalyticsAuditActivityRow {
	const text = (key: string) => auditMetadataText(row, key);
	const clientId = text("clientId");
	return {
		action: row.action,
		actorId: row.actorId,
		actorType: row.actorType,
		resourceId: row.resourceId,
		timestamp: Math.floor(row.timestamp.getTime() / 1000),
		appId: text("appId"),
		durationMs: auditMetadataNumber(row, "durationMs"),
		errorCode: text("errorCode"),
		executionId: text("executionId"),
		traceId: text("traceId"),
		clientId,
		subjectUserId: text("subjectUserId"),
		agentTediId: text("agentTediId"),
		oauthClientId: clientId ?? text("oauthClientId"),
		delegationMode: text("delegationMode"),
		denialReason: text("denialReason"),
		httpStatus: auditMetadataNumber(row, "httpStatus"),
		mcpMethod: text("mcpMethod"),
		riskTier: text("riskTier"),
	};
}
