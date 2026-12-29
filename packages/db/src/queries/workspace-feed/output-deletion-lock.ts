import { sql } from "drizzle-orm";
import { pgTextArray } from "../../core-store/pg-sql";
import type { DbQueryClient } from "../../query-client";

/** Lock before any statement reads the deletion record, in the same batch. */
export function lockWorkspaceOutputProjection(
	db: DbQueryClient,
	organizationId: string,
	outputIds: string[],
) {
	const keys = outputIds.map((id) =>
		JSON.stringify(["workspace-output-projection", organizationId, id]),
	);
	// Sort lock keys so overlapping projection batches acquire them in one order.
	return db.run(sql`
		SELECT pg_advisory_xact_lock(lock_key)
		FROM (
			SELECT DISTINCT hashtextextended(key, 0) AS lock_key
			FROM unnest(${pgTextArray(keys)}::text[]) AS key
		) AS locks
		ORDER BY lock_key
	`);
}
