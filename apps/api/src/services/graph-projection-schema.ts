/// <reference path="../../worker-configuration.d.ts" />

import { runCypherWithParams } from "../integrations/graph-db/client";
import { MANAGED_NODE_LABELS } from "./graph-projection-schema-ddl";

export {
	ensureGraphProjectionSchema,
	GRAPH_PROJECTION_INDEX_STATEMENTS,
	GRAPH_PROJECTION_SCHEMA_STATEMENTS,
	GRAPH_PROJECTION_SCHEMA_VERSION,
	type GraphProjectionSchemaState,
	readGraphProjectionSchemaState,
} from "./graph-projection-schema-ddl";

const MANAGED_RELATIONSHIP_TYPES = [
	"CAUSED_BY",
	"CONTRADICTS",
	"SUPERSEDES",
	"APPLIES_TO",
	"LEARNED_FROM",
	"REQUIRES",
	"RELATED_TO",
	"IN_DOMAIN",
	"OWNED_BY",
	"PARENT_OF",
	"DECIDED_BY",
	"COMPLETED_AS",
	"SERVES_OBJECTIVE",
	"GATED_BY",
	"INFORMED_BY",
	"USED",
	"IGNORED",
	"PRECEDED_BY",
	"SYNTHESIZED_FROM",
	"OPERATES_IN",
	"EXPERT_IN",
	"PROMOTED_FROM",
	"SUPPORTS",
	"MERGED_INTO",
	"RESOLVES_TO",
	"SUPPORTED_BY",
	"DECIDED_IN",
] as const;

const GRAPH_PROJECTION_CLEANUP_BATCH_SIZE = 500;
const MAX_CLEANUP_BATCHES = 10_000;

/**
 * Collapse duplicate managed relationships without sorting or aggregating the
 * tenant's full relationship cohort. `EXISTS` stops after one lower-element-id
 * keeper is found, then `LIMIT` bounds the eager read/delete isolation buffer
 * to one cleanup batch. The element id is compared only inside this
 * transaction; it is never persisted or used as a cross-request cursor.
 */
const DUPLICATE_MANAGED_RELATIONSHIP_CLEANUP_QUERY = `
	MATCH (source {orgId: $orgId})-[duplicate]->(target {orgId: $orgId})
	WHERE type(duplicate) IN $managedRelationshipTypes
	  AND EXISTS {
		MATCH (source)-[keeper]->(target)
		WHERE type(keeper) = type(duplicate)
		  AND elementId(keeper) < elementId(duplicate)
	  }
	WITH duplicate
	LIMIT $batchSize
	DELETE duplicate
	RETURN count(duplicate) AS removed
`;

async function runBoundedCleanup(input: {
	env: CloudflareEnv;
	query: string;
	parameters: Record<string, unknown>;
	name: string;
	beforeBatch?: () => Promise<void>;
}): Promise<number> {
	let total = 0;
	for (let batch = 0; batch < MAX_CLEANUP_BATCHES; batch++) {
		await input.beforeBatch?.();
		const [row] = await runCypherWithParams(input.env, input.query, {
			...input.parameters,
			batchSize: GRAPH_PROJECTION_CLEANUP_BATCH_SIZE,
		});
		const removed = Number(row?.removed ?? 0);
		total += removed;
		if (removed < GRAPH_PROJECTION_CLEANUP_BATCH_SIZE) return total;
	}
	throw new Error(
		`${input.name} exceeded ${MAX_CLEANUP_BATCHES} bounded cleanup batches`,
	);
}

export async function sweepGraphProjectionRepair(input: {
	env: CloudflareEnv;
	organizationId: string;
	repairEpoch: string;
	projectionEpoch?: string;
	beforeBatch?: () => Promise<void>;
}): Promise<{
	relationshipsRemoved: number;
	attachedRelationshipsRemoved: number;
	duplicateRelationshipsRemoved: number;
	nodesRemoved: number;
}> {
	const parameters = {
		orgId: input.organizationId,
		repairEpoch: input.repairEpoch,
		projectionEpoch: input.projectionEpoch ?? null,
		managedRelationshipTypes: [...MANAGED_RELATIONSHIP_TYPES],
		managedNodeLabels: [...MANAGED_NODE_LABELS],
	};
	const relationshipsRemoved = await runBoundedCleanup({
		env: input.env,
		name: "stale managed relationship sweep",
		query: `
		MATCH (source {orgId: $orgId})-[r]->(target {orgId: $orgId})
		WHERE type(r) IN $managedRelationshipTypes
		  AND (
			coalesce(r.projectionRepairEpoch, '') <> $repairEpoch
			AND (
				$projectionEpoch IS NULL
				OR coalesce(r.projectionEpoch, '') <> $projectionEpoch
			)
		  )
		WITH r
		LIMIT $batchSize
		DELETE r
		RETURN count(r) AS removed
		`,
		parameters,
		beforeBatch: input.beforeBatch,
	});
	const attachedRelationshipsRemoved = await runBoundedCleanup({
		env: input.env,
		name: "stale node relationship sweep",
		query: `
		MATCH (n {orgId: $orgId})-[r]-()
		WHERE any(label IN labels(n) WHERE label IN $managedNodeLabels)
		  AND (
			coalesce(n.projectionRepairEpoch, '') <> $repairEpoch
			AND (
				$projectionEpoch IS NULL
				OR coalesce(n.projectionEpoch, '') <> $projectionEpoch
			)
		  )
		WITH DISTINCT r
		LIMIT $batchSize
		DELETE r
		RETURN count(r) AS removed
		`,
		parameters,
		beforeBatch: input.beforeBatch,
	});
	const nodesRemoved = await runBoundedCleanup({
		env: input.env,
		name: "stale isolated node sweep",
		query: `
		MATCH (n {orgId: $orgId})
		WHERE any(label IN labels(n) WHERE label IN $managedNodeLabels)
		  AND (
			coalesce(n.projectionRepairEpoch, '') <> $repairEpoch
			AND (
				$projectionEpoch IS NULL
				OR coalesce(n.projectionEpoch, '') <> $projectionEpoch
			)
		  )
		  AND NOT (n)--()
		WITH n
		LIMIT $batchSize
		DELETE n
		RETURN count(n) AS removed
		`,
		parameters,
		beforeBatch: input.beforeBatch,
	});
	const duplicateRelationshipsRemoved = await runBoundedCleanup({
		env: input.env,
		name: "duplicate managed relationship sweep",
		query: DUPLICATE_MANAGED_RELATIONSHIP_CLEANUP_QUERY,
		parameters,
		beforeBatch: input.beforeBatch,
	});
	return {
		relationshipsRemoved,
		attachedRelationshipsRemoved,
		duplicateRelationshipsRemoved,
		nodesRemoved,
	};
}

/**
 * Remove rows from prior projection generations after the ordered outbox is
 * caught up. Unlike the baseline repair sweep, this intentionally ignores
 * projectionRepairEpoch: rows created after the baseline high-water mark were
 * drained normally and therefore do not carry the baseline repair token.
 */
export async function sweepGraphProjectionEpoch(input: {
	env: CloudflareEnv;
	organizationId: string;
	projectionEpoch: string;
	beforeBatch?: () => Promise<void>;
}): Promise<{
	relationshipsRemoved: number;
	attachedRelationshipsRemoved: number;
	duplicateRelationshipsRemoved: number;
	nodesRemoved: number;
}> {
	const parameters = {
		orgId: input.organizationId,
		projectionEpoch: input.projectionEpoch,
		managedRelationshipTypes: [...MANAGED_RELATIONSHIP_TYPES],
		managedNodeLabels: [...MANAGED_NODE_LABELS],
	};
	const relationshipsRemoved = await runBoundedCleanup({
		env: input.env,
		name: "prior projection relationship sweep",
		query: `
		MATCH (source {orgId: $orgId})-[r]->(target {orgId: $orgId})
		WHERE type(r) IN $managedRelationshipTypes
		  AND coalesce(r.projectionEpoch, '') <> $projectionEpoch
		WITH r
		LIMIT $batchSize
		DELETE r
		RETURN count(r) AS removed
		`,
		parameters,
		beforeBatch: input.beforeBatch,
	});
	const attachedRelationshipsRemoved = await runBoundedCleanup({
		env: input.env,
		name: "prior projection node relationship sweep",
		query: `
		MATCH (n {orgId: $orgId})-[r]-()
		WHERE any(label IN labels(n) WHERE label IN $managedNodeLabels)
		  AND coalesce(n.projectionEpoch, '') <> $projectionEpoch
		WITH DISTINCT r
		LIMIT $batchSize
		DELETE r
		RETURN count(r) AS removed
		`,
		parameters,
		beforeBatch: input.beforeBatch,
	});
	const nodesRemoved = await runBoundedCleanup({
		env: input.env,
		name: "prior projection isolated node sweep",
		query: `
		MATCH (n {orgId: $orgId})
		WHERE any(label IN labels(n) WHERE label IN $managedNodeLabels)
		  AND coalesce(n.projectionEpoch, '') <> $projectionEpoch
		  AND NOT (n)--()
		WITH n
		LIMIT $batchSize
		DELETE n
		RETURN count(n) AS removed
		`,
		parameters,
		beforeBatch: input.beforeBatch,
	});
	const duplicateRelationshipsRemoved = await runBoundedCleanup({
		env: input.env,
		name: "duplicate managed relationship sweep",
		query: DUPLICATE_MANAGED_RELATIONSHIP_CLEANUP_QUERY,
		parameters,
		beforeBatch: input.beforeBatch,
	});
	return {
		relationshipsRemoved,
		attachedRelationshipsRemoved,
		duplicateRelationshipsRemoved,
		nodesRemoved,
	};
}
