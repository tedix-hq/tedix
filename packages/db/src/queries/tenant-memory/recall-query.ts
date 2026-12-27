import { and, eq, sql, type SQL, type SQLWrapper } from "drizzle-orm";

import type { DbQueryClient } from "../../query-client";
import { memoryFacts } from "../../schema/memory-facts";
import type { RecallScope } from "../memory-graph/recall-types";

export function recallTime(db: object, value: SQL): SQL {
	return sql`datetime(${value})`;
}

export function recallInstant(db: object, value: string): SQL {
	return recallTime(db, sql`${value}`);
}
export function factLookup(): SQL {
	const facts = memoryFacts;
	return sql`${facts} INDEXED BY sqlite_autoindex_memory_facts_1`;
}

/** Leaves out a rule or learned lesson that waits for approval or was replaced. */
export function notWaitingRule(
	reviewStatus: SQLWrapper = memoryFacts.reviewStatus,
	topicKey: SQLWrapper = memoryFacts.topicKey,
): SQL {
	return sql`NOT (coalesce(${reviewStatus}, '') IN ('pending', 'superseded') AND coalesce(${topicKey}, '') LIKE 'learning-feed:%')`;
}

/** What a rule that was in use replaced stays out of use while it waits again. */
export function stillReplaces(alias: SQL): SQL {
	return sql`((NOT (coalesce(${alias}.review_status, '') = 'pending' AND coalesce(${alias}.topic_key, '') LIKE 'learning-feed:%') AND NOT (coalesce(${alias}.review_status, '') = 'superseded' AND coalesce(json_extract(${alias}.metadata, '$.onlyWaited'), 0) = 1)) OR coalesce(json_extract(${alias}.metadata, '$.learningFeed.autoConfirmed'), 0) = 1 OR EXISTS (SELECT 1 FROM json_each(${alias}.metadata, '$.memoryAdapterRevisions') revision WHERE json_extract(revision.value, '$.review') = 'approved'))`;
}

function inUseColumns(): SQL {
	const f = memoryFacts;
	return and(
		sql`${f.archivedAt} IS NULL`,
		sql`coalesce(${f.reviewStatus}, '') NOT IN ('restricted','rejected','superseded','stale','disputed')`,
		notWaitingRule(),
	)!;
}

export function eligibleColumns(db: DbQueryClient, scope: RecallScope): SQL {
	const f = memoryFacts;
	return and(
		eq(f.organizationId, scope.organizationId),
		inUseColumns(),
		sql`(${f.visibility} IN ('org','shared') OR (${f.visibility} = 'private' AND ${f.tediId} = ${scope.tediId ?? ""}))`,
		sql`${f.confidence} >= ${scope.minConfidence ?? 0.3}`,
		scope.includeGraphAnchors
			? undefined
			: sql`coalesce(${f.memoryScope}, '') != 'graph' AND coalesce(${f.usePolicy}, '') != 'do_not_inject_automatically'`,
		scope.domainIds?.length
			? sql`${f.domainId} IN (SELECT value FROM json_each(${JSON.stringify(scope.domainIds)}))`
			: undefined,
		scope.factTypes?.length
			? sql`${f.factType} IN (SELECT value FROM json_each(${JSON.stringify(scope.factTypes)}))`
			: undefined,
	)!;
}

/** Applied before each arm's LIMIT, and again when hydrating external IDs. */
export function eligible(db: DbQueryClient, scope: RecallScope): SQL {
	return and(eligibleColumns(db, scope), inUseLifecycle(db, scope))!;
}

/** Counts use the endpoint's lifecycle, independent of the caller's recall filters. */
export function inUseFact(db: DbQueryClient, scope: RecallScope): SQL {
	return and(
		eq(memoryFacts.organizationId, scope.organizationId),
		inUseColumns(),
		inUseLifecycle(db, scope),
	)!;
}

function inUseLifecycle(db: DbQueryClient, scope: RecallScope): SQL {
	const now = scope.now ?? new Date().toISOString();
	const f = memoryFacts;
	return and(
		sql`coalesce(json_extract(${f.metadata}, '$.learningFeed.evidence.state'), '') != 'held'`,
		sql`(${f.validTo} IS NULL OR ${recallTime(db, sql`${f.validTo}`)} > ${recallInstant(db, now)})`,
		sql`(${f.validFrom} IS NULL OR ${recallTime(db, sql`${f.validFrom}`)} <= ${recallInstant(db, now)})`,
		sql`(json_extract(${f.metadata}, '$.expiresAt') IS NULL OR ${recallTime(db, sql`json_extract(${f.metadata}, '$.expiresAt')`)} > ${recallInstant(db, now)})`,
		// Edge direction is newer/source -> older/target for supersedes. For a
		// contradiction either direction is allowed; actual validity time wins.
		// A rule no one approved hides nothing.
		// NOT INDEXED preserves rowid seeks from the incident-edge list; otherwise
		// selective relation estimates can make SQLite walk the type index instead.
		sql`NOT EXISTS (
			SELECT 1 FROM memory_edges e NOT INDEXED CROSS JOIN memory_facts newer INDEXED BY sqlite_autoindex_memory_facts_1
			WHERE e.rowid IN (
				SELECT rowid FROM memory_edges INDEXED BY sqlite_autoindex_memory_edges_2 WHERE source_fact_id = ${f.id}
				UNION SELECT rowid FROM memory_edges INDEXED BY idx_memory_edges_target WHERE target_fact_id = ${f.id}
			)
			AND newer.organization_id = ${scope.organizationId}
			AND newer.id = CASE WHEN e.target_fact_id = ${f.id} THEN e.source_fact_id ELSE e.target_fact_id END
			AND ((e.relation_type = 'supersedes' AND e.target_fact_id = ${f.id} AND ${stillReplaces(sql`newer`)})
			OR (e.relation_type = 'contradicts' AND ${notWaitingRule(sql`newer.review_status`, sql`newer.topic_key`)}
			AND newer.archived_at IS NULL AND (newer.valid_to IS NULL OR ${recallTime(db, sql`newer.valid_to`)} > ${recallInstant(db, now)})
			AND NOT EXISTS (SELECT 1 FROM memory_edges replacement WHERE replacement.relation_type = 'supersedes' AND replacement.source_fact_id = ${f.id} AND replacement.target_fact_id = newer.id)
			AND (${recallTime(db, sql`coalesce(newer.valid_from,newer.created_at)`)} > ${recallTime(db, sql`coalesce(${f.validFrom},${f.createdAt})`)}
			OR (${recallTime(db, sql`coalesce(newer.valid_from,newer.created_at)`)} = ${recallTime(db, sql`coalesce(${f.validFrom},${f.createdAt})`)} AND newer.id > ${f.id}))))
		)`,
	)!;
}
