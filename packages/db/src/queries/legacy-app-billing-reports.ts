import { and, isNull, sql, type SQL } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import { pgTextArray } from "../core-store/pg-sql";
import { appCatalogSyncLogs as logs, apps } from "../schema-pg/core";
import { aggregateEntryMissingAppId } from "./app-reference-maintenance";
import type { LegacyAppMetadataReport } from "./production-reports";

export async function readLegacyAppMetadataReport(
	db: DbQueryClient,
): Promise<LegacyAppMetadataReport> {
	const metadata = apps.metadata;
	const jsonType = (path: readonly string[]) =>
		sql`jsonb_typeof(${metadata} #> ${sql.raw(`'${pgTextArray(path).replaceAll("'", "''")}'`)}::text[])`;
	const present = (path: readonly string[]) =>
		sql`coalesce(${jsonType(path)}, 'null') <> 'null'`;
	const object = sql`jsonb_typeof(${metadata}) = 'object'`;
	const count = (condition: SQL) =>
		sql<number>`coalesce(sum(CASE WHEN ${object} THEN CASE WHEN ${condition} THEN 1 ELSE 0 END ELSE 0 END), 0)`.mapWith(
			Number,
		);
	const [appCounts] = await db
		.select({
			apps: sql<number>`count(*)`.mapWith(Number).as("apps"),
			metadataNotJson: sql<number>`0`.mapWith(Number).as("metadata_not_json"),
			metadataJsonString:
				sql<number>`coalesce(sum(CASE WHEN jsonb_typeof(${metadata}) = 'string' THEN 1 ELSE 0 END), 0)`
					.mapWith(Number)
					.as("metadata_json_string"),
			scopeSyncLegacyKeys: count(
				sql`(${present(["mcpConfig", "scopeSync", "registerPath"])} OR ${present(["mcpConfig", "scopeSync", "syncPathTemplate"])} OR ${present(["mcpConfig", "scopeSync", "syncMethod"])})`,
			).as("scope_sync_legacy_keys"),
			blogConfigLanguage: count(present(["blogConfig", "language"])).as(
				"blog_config_language",
			),
			aggregateEntriesWithoutAppId: count(aggregateEntryMissingAppId()).as(
				"aggregate_entries_without_app_id",
			),
			catalogBaseAppsWithoutAutoSync:
				sql<number>`coalesce(sum(CASE WHEN ${apps.sourceAppId} IS NULL AND ${apps.catalogAppId} IS NOT NULL AND coalesce(CASE WHEN ${object} THEN ${jsonType(["mcpConfig", "autoSync"])} END, '') <> 'boolean' THEN 1 ELSE 0 END), 0)`
					.mapWith(Number)
					.as("catalog_base_apps_without_auto_sync"),
			openApiAppsWithConnectionLabel: count(
				sql`(${present(["mcpConfig", "openApiSync"])} AND ${present(["mcpConfig", "connectionLabel"])})`,
			).as("openapi_apps_with_connection_label"),
			appsWithConnectionLabel: count(
				present(["mcpConfig", "connectionLabel"]),
			).as("apps_with_connection_label"),
			appsWithLabelledAggregateEntries: count(
				sql`(jsonb_path_exists(${metadata}, '$.mcpConfig.aggregateApps[*].connectionLabel ? (@ != null)') OR jsonb_path_exists(${metadata}, '$.mcpConfig.inactiveAggregateApps[*].connectionLabel ? (@ != null)'))`,
			).as("apps_with_labelled_aggregate_entries"),
		})
		.from(apps);
	const detailsText = sql`${logs.details}::text`;
	const detailsSource = sql`${logs.details} ->> 'source'`;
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
				sql`translate(${detailsText}, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') LIKE translate(${'%-live"%'}, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') ESCAPE ''`,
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
		appsWithLabelledAggregateEntries:
			appCounts?.appsWithLabelledAggregateEntries ?? 0,
		syncLogsWithLiveFileMarker: logCounts?.syncLogsWithLiveFileMarker ?? 0,
	};
}
