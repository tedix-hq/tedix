import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import {
	coreStore,
	jsonParameter,
	jsonRead,
	jsonType,
} from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { memoryFacts as d1MemoryFacts } from "../../schema/memory-facts";
import { normalizeTenantScope, type TenantScope } from "../../tenant-scope";

/** List recorded receipts without returning historical fact text. */
export function listRecentOrganizationMemoryRevisions(
	db: DbQueryClient,
	scope: TenantScope,
	limit: number,
) {
	const { organizationId } = normalizeTenantScope(scope);
	const facts = coreTable(db, d1MemoryFacts);
	const historyPath = ["memoryAdapterRevisions"];
	const history = sql`CASE WHEN ${jsonType(db, facts.metadata, historyPath)} = 'array'
		THEN ${jsonRead(db, facts.metadata, historyPath, "json")} ELSE ${jsonParameter(db, [])} END`;
	const revisions =
		coreStore(db) === "postgres"
			? sql`jsonb_array_elements(${history}) AS receipt(value)`
			: sql`json_each(${history}) AS receipt`;
	const receipt = sql`receipt.value`;
	const writtenAt = sql<string>`${jsonRead(db, receipt, ["writtenAt"])}`;
	const revision =
		sql<number>`${jsonRead(db, receipt, ["revision"], "number")}`.mapWith(
			Number,
		);
	// Captured revisions carry the fact's SQL CURRENT_TIMESTAMP form (a space,
	// no milliseconds) beside adapter ISO times; compare them as instants.
	const revisionTime =
		coreStore(db) === "postgres"
			? sql`nullif(${writtenAt}, '')::timestamp`
			: sql`julianday(${writtenAt})`;
	return db
		.select({
			factId: facts.id,
			factPreview:
				sql<string>`substr(coalesce(nullif(${facts.summary}, ''), ${facts.content}), 1, 120)`.as(
					"fact_preview",
				),
			revisionId: sql<string>`${jsonRead(db, receipt, ["revisionId"])}`.as(
				"revision_id",
			),
			revision: revision.as("revision_number"),
			writtenAt: writtenAt.as("revision_written_at"),
			actorId:
				sql<string>`${jsonRead(db, receipt, ["provenance", "actor", "id"])}`.as(
					"revision_actor_id",
				),
			actorKind:
				sql<string>`${jsonRead(db, receipt, ["provenance", "actor", "kind"])}`.as(
					"revision_actor_kind",
				),
			source:
				sql<string>`${jsonRead(db, receipt, ["provenance", "source", "surface"])}`.as(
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
			),
		)
		.orderBy(
			sql`${revisionTime} DESC NULLS LAST`,
			desc(facts.id),
			desc(revision),
		)
		.limit(limit);
}
