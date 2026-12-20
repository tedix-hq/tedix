import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { type SQL, sql } from "drizzle-orm";
import { coreStore, jsonParameter } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import type { projects } from "../../schema/projects";

/** Preserve observer settings and only change triage through its dedicated input. */
export function buildProjectMetadataUpdate(
	db: DbQueryClient,
	storedMetadata: typeof projects.metadata,
	{
		metadata,
		workTriage,
	}: { metadata?: Record<string, JsonValue>; workTriage?: JsonValue },
): SQL | undefined {
	if (metadata === undefined && workTriage === undefined) return undefined;

	const postgres = coreStore(db) === "postgres";
	let base: SQL | typeof storedMetadata = storedMetadata;
	if (metadata !== undefined) {
		const replacement = jsonParameter(db, metadata);
		base = postgres
			? sql`CASE WHEN (${storedMetadata} -> 'repositoryObserver') IS NOT NULL
			THEN (${replacement} - 'repositoryObserver') || jsonb_build_object('repositoryObserver', ${storedMetadata} -> 'repositoryObserver')
			ELSE ${replacement} - 'repositoryObserver' END`
			: sql`CASE WHEN json_type(${storedMetadata}, '$.repositoryObserver') IS NOT NULL
			THEN json_set(json_remove(json(${replacement}), '$.repositoryObserver'), '$.repositoryObserver', json_extract(${storedMetadata}, '$.repositoryObserver'))
			ELSE json_remove(json(${replacement}), '$.repositoryObserver') END`;
	}

	if (workTriage !== undefined) {
		const triage = jsonParameter(db, { workTriage });
		return postgres
			? sql`coalesce(${base}, '{}'::jsonb) || ${triage}`
			: sql`json_patch(coalesce(${base}, '{}'), ${triage})`;
	}

	return postgres
		? sql`(coalesce(${base}, '{}'::jsonb) - 'workTriage') || case when ${storedMetadata} ? 'workTriage' then jsonb_build_object('workTriage', ${storedMetadata} -> 'workTriage') else '{}'::jsonb end`
		: sql`case when json_type(${storedMetadata}, '$.workTriage') is not null then json_set(${base}, '$.workTriage', json_extract(${storedMetadata}, '$.workTriage')) else json_remove(${base}, '$.workTriage') end`;
}
