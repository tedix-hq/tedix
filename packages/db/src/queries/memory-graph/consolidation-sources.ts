import { and, eq, isNull, sql } from "drizzle-orm";
import { memoryFacts } from "../../schema-pg/tables/memory";

import type { DbQueryClient } from "../../query-client";
import { type MemoryFact } from "../../schema/memory-facts";
import {
	notLearnedInChat,
	notWaitingRule,
	stillReplaces,
} from "./recall-query";

export interface ConsolidationTarget {
	entityKey: string;
	topicKey: string | null;
	tediId: string | null;
	visibility: MemoryFact["visibility"];
	memoryScope: MemoryFact["memoryScope"];
}

export function observationSql() {
	const factsById = sql`${memoryFacts}`;
	const derivedFacts = sql`${memoryFacts}`;
	const observationTopic = sql<
		string | null
	>`CASE WHEN jsonb_typeof(${memoryFacts.metadata} #> '{observationTopic}')  = 'string'
	THEN nullif(trim(${memoryFacts.metadata} #>> '{observationTopic}'), '') ELSE NULL END`;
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
	const { memoryFacts, observationTopic } = observationSql();
	return topicKey
		? sql`(${memoryFacts.topicKey} = ${topicKey} OR ${observationTopic} = ${topicKey})`
		: undefined;
}

export function targetScope(
	db: DbQueryClient,
	orgId: string,
	target: ConsolidationTarget,
) {
	const { memoryFacts } = observationSql();
	return and(
		eq(memoryFacts.organizationId, orgId),
		target.tediId
			? eq(memoryFacts.tediId, target.tediId)
			: isNull(memoryFacts.tediId),
		sql`${memoryFacts.visibility} IS NOT DISTINCT FROM ${target.visibility}`,
		sql`${memoryFacts.memoryScope} IS NOT DISTINCT FROM ${target.memoryScope}`,
	);
}

export function rawSources(db: DbQueryClient, orgId: string) {
	const { memoryFacts } = observationSql();
	return and(
		eq(memoryFacts.organizationId, orgId),
		isNull(memoryFacts.validTo),
		isNull(memoryFacts.archivedAt),
		eq(memoryFacts.status, "active"),
		notWaitingRule(),
		notLearnedInChat(),
		sql`coalesce(${memoryFacts.reviewStatus}, '') NOT IN ('rejected', 'restricted', 'stale', 'superseded')`,
		sql`coalesce(${memoryFacts.usePolicy}, '') != 'do_not_inject_automatically'`,
		sql`coalesce(${memoryFacts.memoryScope}, '') != 'graph'`,
		sql`${memoryFacts.metadata} #>> '{consolidation}' IS NULL`,
		// Personal decision rules retain their own evidence and owner boundary.
		sql`${memoryFacts.metadata} #>> '{learningFeed}' IS NULL`,
		sql`(${memoryFacts.validFrom} IS NULL OR ${memoryFacts.validFrom}::timestamptz <= CURRENT_TIMESTAMP)`,
		sql`(${memoryFacts.metadata} #>> '{expiresAt}' IS NULL OR CASE WHEN pg_input_is_valid(${memoryFacts.metadata} #>> '{expiresAt}', 'timestamp with time zone') THEN (${memoryFacts.metadata} #>> '{expiresAt}')::timestamptz > CURRENT_TIMESTAMP ELSE false END)`,
		sql`NOT EXISTS (SELECT 1 FROM memory_edges edge JOIN memory_facts replacement ON replacement.id = edge.source_fact_id
		WHERE edge.target_fact_id = ${memoryFacts.id} AND edge.relation_type = 'supersedes'
		AND replacement.organization_id = ${orgId}
		AND ${stillReplaces(sql`replacement`)})`,
	);
}
