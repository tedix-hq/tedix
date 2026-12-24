import { sql } from "drizzle-orm";
import { type TenantScope, normalizeTenantScope } from "../../tenant-scope";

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

	const { organizationId: orgId } = normalizeTenantScope(tenantScope);

	const rows = await db.all<{
		id: string;
	}>(sql`SELECT DISTINCT consolidated_fact_id AS id
  FROM memory_fact_citations
  WHERE organization_id = ${orgId} AND cited_fact_id = ANY(${sql.param(citedIds)}::text[])`);
	return rows.map((row) => row.id);
}
