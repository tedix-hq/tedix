import { sql, type SQL } from "drizzle-orm";
import { pgTextArray } from "../core-store/pg-sql";
import { apps } from "../schema-pg/tables/access";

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

/** Text at a metadata path; absent or non-object parents read as NULL. */
export function metadataAt(path: AppReferenceMetadataPath): SQL {
	return sql`${apps.metadata} #>> ${pgPathLiteral(path.slice(2).split("."))}::text[]`;
}

/** Inline constant paths so the same read in SELECT and GROUP BY matches (42803). */
function pgPathLiteral(path: readonly string[]): SQL {
	return sql.raw(`'${pgTextArray(path).replaceAll("'", "''")}'`);
}

export function scanColumns() {
	return {
		id: apps.id,
		organizationId: apps.organizationId,
		slug: apps.slug,
		aggregateAppsJson: sql<
			string | null
		>`${metadataAt(AGGREGATE_APPS_PATH)}`.as("aggregate_apps_json"),
		inactiveAggregateAppsJson: sql<
			string | null
		>`${metadataAt(INACTIVE_AGGREGATE_APPS_PATH)}`.as(
			"inactive_aggregate_apps_json",
		),
		guidanceSkillAppsJson: sql<
			string | null
		>`${metadataAt(GUIDANCE_SKILL_APPS_PATH)}`.as("guidance_skill_apps_json"),
		connectionProviderId: sql<
			string | null
		>`${metadataAt(CONNECTION_PROVIDER_ID_PATH)}`.as("connection_provider_id"),
		openApiSyncConnectionProviderId: sql<
			string | null
		>`${metadataAt(OPENAPI_SYNC_CONNECTION_PROVIDER_ID_PATH)}`.as(
			"openapi_sync_connection_provider_id",
		),
	};
}

function aggregateArray(key: string): SQL {
	return sql`${apps.metadata} #> ${pgPathLiteral(["mcpConfig", key])}::text[]`;
}

/** True when any active or inactive aggregate entry satisfies `predicate`. */
export function anyAggregateEntry(predicate: SQL): SQL {
	const entries = (key: string) => {
		const value = aggregateArray(key);
		return sql`jsonb_array_elements(CASE WHEN jsonb_typeof(${value}) = 'array' THEN ${value} ELSE '[]'::jsonb END) AS entries(value)`;
	};
	return sql`(EXISTS (SELECT 1 FROM ${entries("aggregateApps")} WHERE jsonb_typeof(value) = 'object' AND ${predicate})
		OR EXISTS (SELECT 1 FROM ${entries("inactiveAggregateApps")} WHERE jsonb_typeof(value) = 'object' AND ${predicate}))`;
}

export function aggregateArraysPresent(): SQL {
	return sql`(jsonb_typeof(${aggregateArray("aggregateApps")}) = 'array' OR jsonb_typeof(${aggregateArray("inactiveAggregateApps")}) = 'array')`;
}

/** An `apps` row holds at least one aggregate entry without an `appId`. */
export function aggregateEntryMissingAppId(): SQL {
	return sql`(${aggregateArraysPresent()} AND ${anyAggregateEntry(
		sql`coalesce(value #>> '{appId}'::text[], '') = ''`,
	)})`;
}
