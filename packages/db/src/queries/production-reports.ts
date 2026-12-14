/**
 * Statements of the reviewed production report catalog. Each one is a bounded
 * aggregate, catalog-statistics or query-plan read: none returns a stored row,
 * none writes, and none takes SQL from its caller. Postgres plans use plain
 * `EXPLAIN`, which plans the statement without running it.
 */

import { and, asc, gt, isNull, sql, type SQL } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import { coreTable } from "../core-store/client";
import {
	coreStore,
	jsonType,
	likeText,
	type CoreStore,
} from "../core-store/dialect";
import { apps as schemaApps } from "../schema/apps";
import { appCatalogSyncLogs as schemaAppCatalogSyncLogs } from "../schema/catalog";
import { tedis as schemaTedis } from "../schema/tedis";
import { aggregateEntryMissingAppId } from "./app-reference-maintenance";
import {
	D1_RETENTION_TABLES,
	D1RetentionEstimateDeadlineError,
	d1RetentionEffectiveKeepDays,
	d1RetentionPolicyCutoff,
	estimateD1RetentionBacklog,
	listActiveD1RetentionPolicies,
} from "./d1-retention";
import {
	buildScorecardActivityAttemptsQuery,
	buildScorecardHistoryAttemptsQuery,
	buildScorecardSessionsQuery,
} from "./work-items/agent-scorecard";

/** A plan line, indented by its depth in the plan tree. */
export async function explainReportQuery(
	db: DbQueryClient,
	query: { getSQL(): SQL },
): Promise<string[]> {
	if (coreStore(db) === "postgres") {
		const rows = (await db.all(
			sql`EXPLAIN (COSTS TRUE, FORMAT TEXT) ${query.getSQL()}`,
		)) as Array<Record<string, unknown>>;
		return rows.map((row) => String(row["QUERY PLAN"] ?? ""));
	}
	const rows = (await db.all(
		sql`EXPLAIN QUERY PLAN ${query.getSQL()}`,
	)) as Array<{ id: number; parent: number; detail: string }>;
	const depth = new Map<number, number>();
	return rows.map((row) => {
		const level = (depth.get(Number(row.parent)) ?? -1) + 1;
		depth.set(Number(row.id), level);
		return `${"  ".repeat(level)}${row.detail}`;
	});
}

/**
 * Plans of the scorecard reads (Work 4a2f7397) for one organization. The
 * session read is planned for a full chunk of placeholder Work ids, the
 * largest list one statement binds.
 */
export async function explainAgentScorecardReads(
	db: DbQueryClient,
	input: { orgId: string; now: Date },
): Promise<Array<{ name: string; plan: string[] }>> {
	const now = input.now.toISOString();
	const day = (days: number) =>
		new Date(input.now.getTime() - days * 86_400_000).toISOString();
	const workIds = Array.from(
		{ length: 500 },
		(_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
	);
	const statements = [
		{
			name: "scorecard_history_attempts_30d",
			query: buildScorecardHistoryAttemptsQuery(db, {
				orgId: input.orgId,
				since: day(30),
				now,
			}),
		},
		{
			name: "scorecard_activity_attempts_24h",
			query: buildScorecardActivityAttemptsQuery(db, {
				orgId: input.orgId,
				since: day(1),
				now,
			}),
		},
		{
			name: "scorecard_sessions_for_work_chunk",
			query: buildScorecardSessionsQuery(db, input.orgId, workIds),
		},
	];
	const plans: Array<{ name: string; plan: string[] }> = [];
	for (const statement of statements)
		plans.push({
			name: statement.name,
			plan: await explainReportQuery(db, statement.query),
		});
	return plans;
}

export interface RetentionBacklogReportRow {
	table: string;
	store: CoreStore;
	/** "active" when a retention policy row runs on the table. */
	policy: "active" | "none";
	keepDays: number;
	/**
	 * D1: the rowid span, an upper bound on stored rows. Postgres: the
	 * planner's row estimate across the table and its partitions.
	 */
	estimatedRows: number | null;
	/** Rows older than the keep window; null when only "some" is known. */
	eligibleRows: number | null;
	/** UTC day of the oldest stored row, D1 only. */
	oldestDay: string | null;
	/** Set when this table could not be read; the other tables still report. */
	error?: "read_failed";
}

async function estimatedTableRows(
	db: DbQueryClient,
	tableName: string,
	table: (typeof D1_RETENTION_TABLES)[string]["table"],
): Promise<number | null> {
	if (coreStore(db) === "postgres") {
		const [row] =
			(await db.all(sql`SELECT coalesce(sum(greatest(c.reltuples, 0)), 0) AS estimated_rows
			FROM pg_class c
			WHERE c.oid = to_regclass(${tableName})
				OR c.oid IN (SELECT i.inhrelid FROM pg_inherits i WHERE i.inhparent = to_regclass(${tableName}))`)) as Array<{
				estimated_rows: number | string | null;
			}>;
		const value = Number(row?.estimated_rows ?? Number.NaN);
		return Number.isFinite(value) ? Math.round(value) : null;
	}
	const [row] = (await db.all(
		sql`SELECT (SELECT max(rowid) FROM ${table}) - (SELECT min(rowid) FROM ${table}) + 1 AS estimated_rows`,
	)) as Array<{ estimated_rows: number | null }>;
	return row?.estimated_rows == null ? 0 : Number(row.estimated_rows);
}

function utcDay(value: unknown): string | null {
	if (typeof value === "number" && Number.isFinite(value))
		return new Date(value * 1000).toISOString().slice(0, 10);
	if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}/.test(value))
		return value.slice(0, 10);
	return null;
}

/**
 * Stored and expired row estimates for every retention-engine table, from
 * indexed probes and planner statistics. Never counts or scans a table. Stops
 * at the deadline and reports which tables it reached.
 */
export async function readRetentionBacklogReport(
	db: DbQueryClient,
	input: { now: Date; deadline: number },
): Promise<{ rows: RetentionBacklogReportRow[]; complete: boolean }> {
	const policies = new Map(
		(await listActiveD1RetentionPolicies(db)).map((policy) => [
			policy.tableName,
			policy,
		]),
	);
	const store = coreStore(db);
	const rows: RetentionBacklogReportRow[] = [];
	for (const tableSpec of Object.values(D1_RETENTION_TABLES)) {
		if (Date.now() >= input.deadline) return { rows, complete: false };
		const policy = policies.get(tableSpec.tableName);
		const keepDays = d1RetentionEffectiveKeepDays(tableSpec, {
			keepDays: policy?.keepDays ?? tableSpec.minKeepDays,
		});
		const base = {
			table: tableSpec.tableName,
			store,
			policy: policy ? ("active" as const) : ("none" as const),
			keepDays,
		};
		try {
			const estimate = await estimateD1RetentionBacklog(
				db,
				tableSpec,
				d1RetentionPolicyCutoff(tableSpec, input.now, { keepDays }),
				input.deadline,
			);
			rows.push({
				...base,
				estimatedRows: await estimatedTableRows(
					db,
					tableSpec.tableName,
					tableSpec.table,
				),
				eligibleRows: estimate.eligibleRows,
				oldestDay: utcDay(estimate.oldest),
			});
		} catch (error) {
			if (error instanceof D1RetentionEstimateDeadlineError)
				return { rows, complete: false };
			rows.push({
				...base,
				estimatedRows: null,
				eligibleRows: null,
				oldestDay: null,
				error: "read_failed",
			});
		}
	}
	return { rows, complete: true };
}

/**
 * One page of live tedis across every organization, in id order, with only
 * the fields that address their runtime object. For platform reports that
 * inspect runtime storage; it returns no tedi content.
 */
export async function listTediRuntimeTargetsPage(
	db: DbQueryClient,
	input: { afterId?: string; limit: number },
): Promise<Array<{ id: string; slug: string }>> {
	const tedis = coreTable(db, schemaTedis);
	return db
		.select({ id: tedis.id, slug: tedis.slug })
		.from(tedis)
		.where(
			and(
				isNull(tedis.retiredAt),
				input.afterId ? gt(tedis.id, input.afterId) : undefined,
			),
		)
		.orderBy(asc(tedis.id))
		.limit(input.limit);
}

/**
 * Counts of stored app metadata still in a shape that a read path converts at
 * read time (Work 3ff56d3e). Each count decides whether that conversion can be
 * deleted: zero means no stored row needs it.
 */
export interface LegacyAppMetadataReport {
	apps: number;
	/** D1 text that is not JSON; Postgres jsonb cannot hold it. */
	metadataNotJson: number;
	/** The whole metadata value is a JSON string (double-encoded). */
	metadataJsonString: number;
	/** mcpConfig.scopeSync.registerPath, syncPathTemplate or syncMethod set. */
	scopeSyncLegacyKeys: number;
	blogConfigLanguage: number;
	/** Apps with an aggregateApps or inactiveAggregateApps entry without appId. */
	aggregateEntriesWithoutAppId: number;
	/** Catalog base apps without a boolean mcpConfig.autoSync. */
	catalogBaseAppsWithoutAutoSync: number;
	/** OpenAPI-synced apps that still hold a top-level mcpConfig.connectionLabel. */
	openApiAppsWithConnectionLabel: number;
	appsWithConnectionLabel: number;
	/** Sync logs labelled only by a `*-live` filesProcessed entry. */
	syncLogsWithLiveFileMarker: number;
}

export async function readLegacyAppMetadataReport(
	db: DbQueryClient,
): Promise<LegacyAppMetadataReport> {
	const apps = coreTable(db, schemaApps);
	const logs = coreTable(db, schemaAppCatalogSyncLogs);
	const postgres = coreStore(db) === "postgres";
	const metadata = apps.metadata;
	const present = (path: readonly string[]) =>
		sql`coalesce(${jsonType(db, metadata, path)}, 'null') <> 'null'`;
	// D1 json_extract raises on text that is not JSON, so every path read
	// runs only on rows whose metadata is a JSON object.
	const object = postgres
		? sql`jsonb_typeof(${metadata}) = 'object'`
		: sql`json_valid(${metadata}) AND json_type(${metadata}) = 'object'`;
	const count = (condition: SQL) =>
		sql<number>`coalesce(sum(CASE WHEN ${object} THEN CASE WHEN ${condition} THEN 1 ELSE 0 END ELSE 0 END), 0)`.mapWith(
			Number,
		);
	const [appCounts] = await db
		.select({
			apps: sql<number>`count(*)`.mapWith(Number).as("apps"),
			metadataNotJson: (postgres
				? sql<number>`0`
				: sql<number>`coalesce(sum(CASE WHEN ${metadata} IS NOT NULL AND NOT json_valid(${metadata}) THEN 1 ELSE 0 END), 0)`
			)
				.mapWith(Number)
				.as("metadata_not_json"),
			metadataJsonString: (postgres
				? sql<number>`coalesce(sum(CASE WHEN jsonb_typeof(${metadata}) = 'string' THEN 1 ELSE 0 END), 0)`
				: sql<number>`coalesce(sum(CASE WHEN json_valid(${metadata}) AND json_type(${metadata}) = 'text' THEN 1 ELSE 0 END), 0)`
			)
				.mapWith(Number)
				.as("metadata_json_string"),
			scopeSyncLegacyKeys: count(
				sql`(${present(["mcpConfig", "scopeSync", "registerPath"])} OR ${present(["mcpConfig", "scopeSync", "syncPathTemplate"])} OR ${present(["mcpConfig", "scopeSync", "syncMethod"])})`,
			).as("scope_sync_legacy_keys"),
			blogConfigLanguage: count(present(["blogConfig", "language"])).as(
				"blog_config_language",
			),
			aggregateEntriesWithoutAppId: count(aggregateEntryMissingAppId(db)).as(
				"aggregate_entries_without_app_id",
			),
			catalogBaseAppsWithoutAutoSync:
				sql<number>`coalesce(sum(CASE WHEN ${apps.sourceAppId} IS NULL AND ${apps.catalogAppId} IS NOT NULL AND coalesce(CASE WHEN ${object} THEN ${jsonType(db, metadata, ["mcpConfig", "autoSync"])} END, '') <> 'boolean' THEN 1 ELSE 0 END), 0)`
					.mapWith(Number)
					.as("catalog_base_apps_without_auto_sync"),
			openApiAppsWithConnectionLabel: count(
				sql`(${present(["mcpConfig", "openApiSync"])} AND ${present(["mcpConfig", "connectionLabel"])})`,
			).as("openapi_apps_with_connection_label"),
			appsWithConnectionLabel: count(
				present(["mcpConfig", "connectionLabel"]),
			).as("apps_with_connection_label"),
		})
		.from(apps);
	const detailsText = postgres
		? sql`${logs.details}::text`
		: sql`${logs.details}`;
	const detailsSource = postgres
		? sql`${logs.details} ->> 'source'`
		: sql`CASE WHEN json_valid(${logs.details}) THEN json_extract(${logs.details}, '$.source') END`;
	const [logCounts] = await db
		.select({
			syncLogsWithLiveFileMarker: sql<number>`count(*)`
				.mapWith(Number)
				.as("sync_logs_with_live_file_marker"),
		})
		.from(logs)
		.where(
			and(
				isNull(logs.source),
				sql`${detailsSource} IS NULL`,
				likeText(db, detailsText, '%-live"%'),
			),
		);
	return {
		apps: appCounts?.apps ?? 0,
		metadataNotJson: appCounts?.metadataNotJson ?? 0,
		metadataJsonString: appCounts?.metadataJsonString ?? 0,
		scopeSyncLegacyKeys: appCounts?.scopeSyncLegacyKeys ?? 0,
		blogConfigLanguage: appCounts?.blogConfigLanguage ?? 0,
		aggregateEntriesWithoutAppId: appCounts?.aggregateEntriesWithoutAppId ?? 0,
		catalogBaseAppsWithoutAutoSync:
			appCounts?.catalogBaseAppsWithoutAutoSync ?? 0,
		openApiAppsWithConnectionLabel:
			appCounts?.openApiAppsWithConnectionLabel ?? 0,
		appsWithConnectionLabel: appCounts?.appsWithConnectionLabel ?? 0,
		syncLogsWithLiveFileMarker: logCounts?.syncLogsWithLiveFileMarker ?? 0,
	};
}
