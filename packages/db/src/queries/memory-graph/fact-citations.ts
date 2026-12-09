import { type TenantScope, normalizeTenantScope } from "../../tenant-scope";
import { sql } from "drizzle-orm";
import { coreStore, anyIds } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";

/**
 * Consolidated facts that cite any of `citedIds`. Triggers on `memory_facts`
 * keep `memory_fact_citations` in step with every metadata write, so the link
 * index alone answers the read.
 */
export async function findCitationDependents(
	db: DbQueryClient,
	tenantScope: TenantScope,
	citedIds: string[],
) {
	if (!citedIds.length) return [];
	const postgres = coreStore(db) === "postgres";
	const { organizationId: orgId } = normalizeTenantScope(tenantScope);
	// Preserve the indexed citation seek on SQLite.
	const rows = await db.all<{
		id: string;
	}>(sql`SELECT DISTINCT consolidated_fact_id AS id
  FROM memory_fact_citations${postgres ? sql`` : sql` INDEXED BY idx_memory_fact_citations_org_cited`}
  WHERE organization_id = ${orgId} AND ${anyIds(db, sql`cited_fact_id`, citedIds)}`);
	return rows.map((row) => row.id);
}
