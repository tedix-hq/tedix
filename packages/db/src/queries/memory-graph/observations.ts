import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";

import type { DbQueryClient } from "../../query-client";
import { type TenantScope, normalizeTenantScope } from "../../tenant-scope";
import { prefixedColumns } from "../../utils/select";
import { observationSql } from "./consolidation-sources";

export async function listMemoryObservations(
	db: DbQueryClient,
	tenantScope: TenantScope,
	options: {
		topicKey?: string;
		tediId?: string;
		limit?: number;
		includeHistory?: boolean;
	} = {},
) {
	const { memoryFacts, derivedFacts } = observationSql();
	const { organizationId: orgId } = normalizeTenantScope(tenantScope);
	return db
		.select(prefixedColumns(memoryFacts, "fact"))
		.from(derivedFacts)
		.where(
			and(
				eq(memoryFacts.organizationId, orgId),
				inArray(memoryFacts.source, [
					"consolidation://observation",
					"consolidation://standing_summary",
				]),
				options.tediId
					? sql`(${memoryFacts.tediId} = ${options.tediId} OR ${memoryFacts.tediId} IS NULL)`
					: isNull(memoryFacts.tediId),
				sql`(${memoryFacts.visibility} IN ('org','shared') OR (${memoryFacts.visibility} = 'private' AND ${memoryFacts.tediId} = ${options.tediId ?? ""}))`,
				sql`${memoryFacts.metadata} #>> '{consolidation}' IS NOT NULL`,
				options.includeHistory
					? undefined
					: and(
							isNull(memoryFacts.validTo),
							isNull(memoryFacts.archivedAt),
							sql`CASE WHEN jsonb_typeof(${memoryFacts.metadata} #> '{consolidation,isHistory}') = 'boolean' THEN (${memoryFacts.metadata} #>> '{consolidation,isHistory}')::boolean END = false`,
						),
				options.topicKey
					? sql`${memoryFacts.metadata} #>> '{consolidation,topicKey}' = ${options.topicKey} OR (${memoryFacts.source} = 'consolidation://standing_summary' AND ${memoryFacts.metadata} #>> '{consolidation,entityKey}' = ${options.topicKey})`
					: undefined,
			),
		)
		.orderBy(desc(memoryFacts.updatedAt), asc(memoryFacts.id))
		.limit(Math.min(100, Math.max(1, options.limit ?? 25)));
}
