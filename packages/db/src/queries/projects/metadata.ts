import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { type SQL, sql } from "drizzle-orm";
import { projects } from "../../schema-pg/tables/work";

/** Preserve observer settings and only change triage through its dedicated input. */
export function buildProjectMetadataUpdate({
	metadata,
	workTriage,
}: {
	metadata?: Record<string, JsonValue>;
	workTriage?: JsonValue;
}): SQL | undefined {
	if (metadata === undefined && workTriage === undefined) return undefined;

	const storedMetadata = projects.metadata;
	let base: SQL | typeof storedMetadata = storedMetadata;
	if (metadata !== undefined) {
		const replacement = sql`${sql.param(metadata, storedMetadata)}::jsonb`;
		base = sql`CASE WHEN (${storedMetadata} -> 'repositoryObserver') IS NOT NULL
			THEN (${replacement} - 'repositoryObserver') || jsonb_build_object('repositoryObserver', ${storedMetadata} -> 'repositoryObserver')
			ELSE ${replacement} - 'repositoryObserver' END`;
	}

	if (workTriage !== undefined) {
		const triage = sql`${sql.param({ workTriage }, storedMetadata)}::jsonb`;
		return sql`coalesce(${base}, '{}'::jsonb) || ${triage}`;
	}

	return sql`(coalesce(${base}, '{}'::jsonb) - 'workTriage') || case when ${storedMetadata} ? 'workTriage' then jsonb_build_object('workTriage', ${storedMetadata} -> 'workTriage') else '{}'::jsonb end`;
}
