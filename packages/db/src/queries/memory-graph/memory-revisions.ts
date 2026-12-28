import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { memoryFacts } from "../../schema-pg/tables/memory";

import type { DbQueryClient } from "../../query-client";

import { normalizeTenantScope, type TenantScope } from "../../tenant-scope";
import { notWaitingRule } from "./recall-query";

/** List recorded receipts without returning historical fact text. */
export function listRecentOrganizationMemoryRevisions(
	db: DbQueryClient,
	scope: TenantScope,
	limit: number,
) {
	const { organizationId } = normalizeTenantScope(scope);
	const facts = memoryFacts;
	const values = sql`${facts.metadata} -> 'memoryAdapterRevisions'`;
	const history = sql`CASE WHEN jsonb_typeof(${values}) = 'array' THEN ${values} ELSE '[]'::jsonb END`;
	const revisions = sql`jsonb_array_elements(${history}) AS receipt(value)`;
	const receipt = sql`receipt.value`;
	const writtenAt = sql<string>`${receipt} #>> '{writtenAt}'`;
	const revision =
		sql<number>`CASE WHEN jsonb_typeof(${receipt} -> 'revision') = 'number' THEN (${receipt} ->> 'revision')::numeric END`.mapWith(
			Number,
		);
	// Captured revisions carry the fact's SQL CURRENT_TIMESTAMP form (a space,
	// no milliseconds) beside adapter ISO times; compare them as instants.
	const revisionTime = sql`nullif(${writtenAt}, '')::timestamp`;
	return db
		.select({
			factId: facts.id,
			factPreview:
				sql<string>`substr(coalesce(nullif(${facts.summary}, ''), ${facts.content}), 1, 120)`.as(
					"fact_preview",
				),
			revisionId: sql<string>`${receipt} #>> '{revisionId}'`.as("revision_id"),
			revision: revision.as("revision_number"),
			writtenAt: writtenAt.as("revision_written_at"),
			actorId: sql<string>`${receipt} #>> '{provenance,actor,id}'`.as(
				"revision_actor_id",
			),
			actorKind: sql<string>`${receipt} #>> '{provenance,actor,kind}'`.as(
				"revision_actor_kind",
			),
			source: sql<string>`${receipt} #>> '{provenance,source,surface}'`.as(
				"revision_source",
			),
		})
		.from(facts)
		.crossJoin(revisions)
		.where(
			and(
				eq(facts.organizationId, organizationId),
				eq(facts.memoryScope, "org"),
				isNull(facts.tediId),
				inArray(facts.visibility, ["org", "shared"]),
				// Unapproved rules are read on the Rules page only.
				notWaitingRule(),
			),
		)
		.orderBy(
			sql`${revisionTime} DESC NULLS LAST`,
			desc(facts.id),
			desc(revision),
		)
		.limit(limit);
}
