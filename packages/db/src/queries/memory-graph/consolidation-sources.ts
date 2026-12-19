import { and, eq, isNull, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { coreStore, jsonRead, jsonType } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import {
	memoryFacts as d1MemoryFacts,
	type MemoryFact,
} from "../../schema/memory-facts";

export interface ConsolidationTarget {
	entityKey: string;
	topicKey: string | null;
	tediId: string | null;
	visibility: MemoryFact["visibility"];
	memoryScope: MemoryFact["memoryScope"];
}

export function observationSql(db: DbQueryClient) {
	const memoryFacts = coreTable(db, d1MemoryFacts);
	// Lifecycle indexes can make D1 scan the active corpus even for two source IDs.
	const factsById =
		coreStore(db) === "postgres"
			? sql`${memoryFacts}`
			: sql`${memoryFacts} INDEXED BY sqlite_autoindex_memory_facts_1`;
	const derivedFacts =
		coreStore(db) === "postgres"
			? sql`${memoryFacts}`
			: sql`${memoryFacts} INDEXED BY idx_memory_facts_source`;
	const observationTopic = sql<
		string | null
	>`CASE WHEN ${jsonType(db, memoryFacts.metadata, ["observationTopic"])}  = 'string'
	THEN nullif(trim(${jsonRead(db, memoryFacts.metadata, ["observationTopic"])}), '') ELSE NULL END`;
	const entityKey = sql<string>`coalesce((SELECT 'entity:' || r.entity_id
	FROM memory_entity_resolutions r JOIN memory_entity_mentions m ON m.id = r.mention_id AND m.organization_id = memory_facts.organization_id
	JOIN memory_entities e ON e.id = r.entity_id AND e.organization_id = memory_facts.organization_id AND e.status = 'active'
	WHERE r.organization_id = memory_facts.organization_id AND r.status = 'active' AND r.valid_to IS NULL
	AND m.source_fact_id = memory_facts.id ORDER BY r.entity_id LIMIT 1), ${observationTopic}, memory_facts.topic_key)`;
	// Source topic keys are state/supersession identities. An explicit observation
	// topic groups independent sources without making them supersede one another.
	const clusterTopic = sql<string | null>`CASE WHEN ${entityKey} LIKE 'entity:%'
	THEN ${observationTopic}
	ELSE coalesce(${observationTopic}, ${memoryFacts.topicKey}) END`;
	return {
		memoryFacts,
		factsById,
		derivedFacts,
		observationTopic,
		entityKey,
		clusterTopic,
	};
}

export function sourceTopic(
	db: DbQueryClient,
	topicKey: string | null | undefined,
) {
	const { memoryFacts, observationTopic } = observationSql(db);
	return topicKey
		? sql`(${memoryFacts.topicKey} = ${topicKey} OR ${observationTopic} = ${topicKey})`
		: undefined;
}

export function targetScope(
	db: DbQueryClient,
	orgId: string,
	target: ConsolidationTarget,
) {
	const { memoryFacts } = observationSql(db);
	return and(
		eq(memoryFacts.organizationId, orgId),
		target.tediId
			? eq(memoryFacts.tediId, target.tediId)
			: isNull(memoryFacts.tediId),
		sql`${memoryFacts.visibility} ${coreStore(db) === "postgres" ? sql`IS NOT DISTINCT FROM` : sql`IS`} ${target.visibility}`,
		sql`${memoryFacts.memoryScope} ${coreStore(db) === "postgres" ? sql`IS NOT DISTINCT FROM` : sql`IS`} ${target.memoryScope}`,
	);
}

export function rawSources(db: DbQueryClient, orgId: string) {
	const { memoryFacts } = observationSql(db);
	return and(
		eq(memoryFacts.organizationId, orgId),
		isNull(memoryFacts.validTo),
		isNull(memoryFacts.archivedAt),
		eq(memoryFacts.status, "active"),
		sql`coalesce(${memoryFacts.reviewStatus}, '') NOT IN ('rejected', 'restricted', 'stale', 'superseded')`,
		sql`coalesce(${memoryFacts.usePolicy}, '') != 'do_not_inject_automatically'`,
		sql`coalesce(${memoryFacts.memoryScope}, '') != 'graph'`,
		sql`${jsonRead(db, memoryFacts.metadata, ["consolidation"])} IS NULL`,
		// Personal decision rules retain their own evidence and owner boundary.
		sql`${jsonRead(db, memoryFacts.metadata, ["learningFeed"])} IS NULL`,
		sql`(${memoryFacts.validFrom} IS NULL OR ${coreStore(db) === "postgres" ? sql`${memoryFacts.validFrom}::timestamptz <= CURRENT_TIMESTAMP` : sql`datetime(${memoryFacts.validFrom}) <= datetime('now')`})`,
		sql`(${jsonRead(db, memoryFacts.metadata, ["expiresAt"])} IS NULL OR ${coreStore(db) === "postgres" ? sql`CASE WHEN pg_input_is_valid(${jsonRead(db, memoryFacts.metadata, ["expiresAt"])}, 'timestamp with time zone') THEN (${jsonRead(db, memoryFacts.metadata, ["expiresAt"])})::timestamptz > CURRENT_TIMESTAMP ELSE false END` : sql`datetime(${jsonRead(db, memoryFacts.metadata, ["expiresAt"])}) > datetime('now')`})`,
		sql`NOT EXISTS (SELECT 1 FROM memory_edges edge JOIN memory_facts replacement ON replacement.id = edge.source_fact_id
		WHERE edge.target_fact_id = ${memoryFacts.id} AND edge.relation_type = 'supersedes'
		AND replacement.organization_id = ${orgId})`,
	);
}
