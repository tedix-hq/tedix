import { sql, type SQL } from "drizzle-orm";
import type { DbClient } from "../client";
import { coreTable } from "../core-store/client";
import { coreStore, jsonRead, jsonType } from "../core-store/dialect";
import { apps as schemaApps } from "../schema/apps";

export const AGGREGATE_APPS_PATH = "$.mcpConfig.aggregateApps";
export const INACTIVE_AGGREGATE_APPS_PATH = "$.mcpConfig.inactiveAggregateApps";
export const GUIDANCE_SKILL_APPS_PATH = "$.mcpConfig.guidanceSkillApps";
export const CONNECTION_PROVIDER_ID_PATH = "$.mcpConfig.connectionProviderId";
export const OPENAPI_SYNC_CONNECTION_PROVIDER_ID_PATH =
	"$.mcpConfig.openApiSync.connectionProviderId";

export type AppReferenceMetadataPath =
	| typeof AGGREGATE_APPS_PATH
	| typeof INACTIVE_AGGREGATE_APPS_PATH
	| typeof GUIDANCE_SKILL_APPS_PATH
	| typeof CONNECTION_PROVIDER_ID_PATH
	| typeof OPENAPI_SYNC_CONNECTION_PROVIDER_ID_PATH;

/** `json_extract` guarded so a malformed metadata row reads as NULL. */
export function metadataAt(db: object, path: AppReferenceMetadataPath): SQL {
	const apps = coreTable(db, schemaApps);
	if (coreStore(db) === "postgres")
		return jsonRead(db, apps.metadata, path.slice(2).split("."));
	return sql`CASE WHEN json_valid(${apps.metadata}) THEN json_extract(${apps.metadata}, ${path}) END`;
}

export function scanColumns(db: DbClient) {
	const apps = coreTable(db, schemaApps);
	return {
		id: apps.id,
		organizationId: apps.organizationId,
		slug: apps.slug,
		aggregateAppsJson: sql<
			string | null
		>`${metadataAt(db, AGGREGATE_APPS_PATH)}`.as("aggregate_apps_json"),
		inactiveAggregateAppsJson: sql<
			string | null
		>`${metadataAt(db, INACTIVE_AGGREGATE_APPS_PATH)}`.as(
			"inactive_aggregate_apps_json",
		),
		guidanceSkillAppsJson: sql<
			string | null
		>`${metadataAt(db, GUIDANCE_SKILL_APPS_PATH)}`.as(
			"guidance_skill_apps_json",
		),
		connectionProviderId: sql<
			string | null
		>`${metadataAt(db, CONNECTION_PROVIDER_ID_PATH)}`.as(
			"connection_provider_id",
		),
		openApiSyncConnectionProviderId: sql<
			string | null
		>`${metadataAt(db, OPENAPI_SYNC_CONNECTION_PROVIDER_ID_PATH)}`.as(
			"openapi_sync_connection_provider_id",
		),
	};
}

/** True when any active or inactive aggregate entry satisfies `predicate`. */
export function anyAggregateEntry(db: object, predicate: SQL): SQL {
	if (coreStore(db) === "postgres") {
		const apps = coreTable(db, schemaApps);
		const array = (key: string) => {
			const value = jsonRead(db, apps.metadata, ["mcpConfig", key], "json");
			return sql`jsonb_array_elements(CASE WHEN jsonb_typeof(${value}) = 'array' THEN ${value} ELSE '[]'::jsonb END) AS entries(value)`;
		};
		return sql`(EXISTS (SELECT 1 FROM ${array("aggregateApps")} WHERE jsonb_typeof(value) = 'object' AND ${predicate})
			OR EXISTS (SELECT 1 FROM ${array("inactiveAggregateApps")} WHERE jsonb_typeof(value) = 'object' AND ${predicate}))`;
	}
	return sql`(EXISTS (SELECT 1 FROM json_each(coalesce(${metadataAt(db, AGGREGATE_APPS_PATH)}, '[]')) WHERE json_type(value) = 'object' AND ${predicate})
		OR EXISTS (SELECT 1 FROM json_each(coalesce(${metadataAt(db, INACTIVE_AGGREGATE_APPS_PATH)}, '[]')) WHERE json_type(value) = 'object' AND ${predicate}))`;
}

export function aggregateArraysPresent(db: object): SQL {
	if (coreStore(db) === "postgres") {
		const apps = coreTable(db, schemaApps);
		return sql`(${jsonType(db, apps.metadata, ["mcpConfig", "aggregateApps"])} = 'array' OR ${jsonType(db, apps.metadata, ["mcpConfig", "inactiveAggregateApps"])} = 'array')`;
	}
	return sql`(json_type(coalesce(${metadataAt(db, AGGREGATE_APPS_PATH)}, 'null')) = 'array' OR json_type(coalesce(${metadataAt(db, INACTIVE_AGGREGATE_APPS_PATH)}, 'null')) = 'array')`;
}

/** An `apps` row holds at least one aggregate entry without an `appId`. */
export function aggregateEntryMissingAppId(db: object): SQL {
	return sql`(${aggregateArraysPresent(db)} AND ${anyAggregateEntry(
		db,
		sql`coalesce(${jsonRead(db, sql`value`, ["appId"])}, '') = ''`,
	)})`;
}
