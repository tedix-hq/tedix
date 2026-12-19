import { and, isNull, sql, type SQL } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import { coreTable } from "../core-store/client";
import { coreStore, jsonType, likeText } from "../core-store/dialect";
import { apps as schemaApps } from "../schema/apps";
import { appCatalogSyncLogs as schemaAppCatalogSyncLogs } from "../schema/catalog-sync";
import { aggregateEntryMissingAppId } from "./app-reference-maintenance";
import type { LegacyAppMetadataReport } from "./production-reports";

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
