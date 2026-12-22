/// <reference path="../../worker-configuration.d.ts" />

import type { GraphProjectionCanonicalEdge } from "@tedix/db/queries/graph-projection-health";
import type { GraphProjectionManagedCounts } from "@tedix/db/queries/graph-projection-health-types";
import { runCypherWithParams } from "./graph-db/client";
import type {
	GraphProjectionEdgeRow,
	GraphProjectionRow,
} from "./graph-projection-health-types";

export async function readGraphProjectionManagedCounts(
	env: CloudflareEnv,
	orgId: string,
): Promise<GraphProjectionManagedCounts> {
	const [row] = await runCypherWithParams(
		env,
		`
		CALL { MATCH (n:Fact {orgId: $orgId}) RETURN count(n) AS facts }
		CALL {
			MATCH (:Fact {orgId: $orgId})-[r]->(:Fact {orgId: $orgId})
			WHERE type(r) IN ['CAUSED_BY', 'CONTRADICTS', 'SUPERSEDES', 'APPLIES_TO', 'LEARNED_FROM', 'REQUIRES', 'RELATED_TO', 'PROMOTED_FROM']
			RETURN count(r) AS edges
		}
		CALL { MATCH (n:Domain {orgId: $orgId}) RETURN count(n) AS domains }
		CALL { MATCH (n:Tedi {orgId: $orgId}) RETURN count(n) AS tedis }
		CALL { MATCH (n:Decision {orgId: $orgId}) RETURN count(n) AS decisions }
		CALL { MATCH (n:Outcome {orgId: $orgId}) RETURN count(n) AS decisionOutcomes }
		CALL {
			MATCH (:Decision {orgId: $orgId})-[r:DECIDED_BY]->(:Tedi {orgId: $orgId})
			RETURN count(r) AS decisionOwners
		}
		CALL {
			MATCH (:Decision {orgId: $orgId})-[r:COMPLETED_AS]->(:Outcome {orgId: $orgId})
			RETURN count(r) AS decisionCompletions
		}
		CALL { MATCH (n:KnowledgeEntry {orgId: $orgId}) RETURN count(n) AS knowledgeEntries }
		CALL { MATCH (n:Skill {orgId: $orgId}) RETURN count(n) AS skills }
		CALL {
			MATCH (:Tedi {orgId: $orgId})-[r:EXPERT_IN]->(:Domain {orgId: $orgId})
			RETURN count(r) AS tediExpertise
		}
		CALL { MATCH (n:Capability {orgId: $orgId}) RETURN count(n) AS capabilities }
		CALL {
			MATCH (source {orgId: $orgId})-[r:SUPPORTS]->(:Capability {orgId: $orgId})
			RETURN count(r) AS capabilityLinks
		}
		CALL { MATCH (n:Entity {orgId: $orgId}) RETURN count(n) AS entities }
		CALL { MATCH (n:EntityResolution {orgId: $orgId}) RETURN count(n) AS entityResolutions }
		RETURN facts, edges, domains, tedis, decisions, decisionOutcomes,
			decisionOwners, decisionCompletions, knowledgeEntries, skills,
			tediExpertise, capabilities, capabilityLinks, entities, entityResolutions
		`,
		{ orgId },
	);
	const value = (key: keyof GraphProjectionManagedCounts) =>
		Number(row?.[key] ?? 0);
	return {
		facts: value("facts"),
		edges: value("edges"),
		domains: value("domains"),
		tedis: value("tedis"),
		decisions: value("decisions"),
		decisionOutcomes: value("decisionOutcomes"),
		decisionOwners: value("decisionOwners"),
		decisionCompletions: value("decisionCompletions"),
		knowledgeEntries: value("knowledgeEntries"),
		skills: value("skills"),
		tediExpertise: value("tediExpertise"),
		capabilities: value("capabilities"),
		capabilityLinks: value("capabilityLinks"),
		entities: value("entities"),
		entityResolutions: value("entityResolutions"),
	};
}

export async function readGraphProjectionRows(
	env: CloudflareEnv,
	orgId: string,
	factIds: string[],
): Promise<GraphProjectionRow[]> {
	if (factIds.length === 0) return [];
	const rows = await runCypherWithParams(
		env,
		`UNWIND $factIds AS factId
		 OPTIONAL MATCH (f:Fact {id: factId, orgId: $orgId})
		 RETURN factId,
		        f.id AS projectedFactId,
		        toString(f.updatedAt) AS projectedUpdatedAt,
		        toString(f.validTo) AS projectedValidTo,
		        toString(f.archivedAt) AS projectedArchivedAt`,
		{ orgId, factIds },
	);

	return rows.map((row) => ({
		factId: String(row.factId),
		projectedFactId:
			typeof row.projectedFactId === "string" ? row.projectedFactId : null,
		projectedUpdatedAt:
			typeof row.projectedUpdatedAt === "string"
				? row.projectedUpdatedAt
				: null,
		projectedValidTo:
			typeof row.projectedValidTo === "string" ? row.projectedValidTo : null,
		projectedArchivedAt:
			typeof row.projectedArchivedAt === "string"
				? row.projectedArchivedAt
				: null,
	}));
}

export async function readGraphProjectionEdgeRows(
	env: CloudflareEnv,
	orgId: string,
	edges: GraphProjectionCanonicalEdge[],
): Promise<GraphProjectionEdgeRow[]> {
	if (edges.length === 0) return [];
	const rows = await runCypherWithParams(
		env,
		`UNWIND $edges AS edge
		 OPTIONAL MATCH (source:Fact {id: edge.sourceFactId, orgId: $orgId})
		                -[r]->
		                (target:Fact {id: edge.targetFactId, orgId: $orgId})
		 WHERE r.id = edge.id AND r.orgId = $orgId
		 RETURN edge.id AS edgeId,
		        r.id AS projectedEdgeId,
		        source.id AS projectedSourceFactId,
		        target.id AS projectedTargetFactId,
		        r.relationType AS projectedRelationType`,
		{
			orgId,
			edges: edges.map((edge) => ({
				id: edge.id,
				sourceFactId: edge.sourceFactId,
				targetFactId: edge.targetFactId,
			})),
		},
	);

	return rows.map((row) => ({
		edgeId: String(row.edgeId),
		projectedEdgeId:
			typeof row.projectedEdgeId === "string" ? row.projectedEdgeId : null,
		projectedSourceFactId:
			typeof row.projectedSourceFactId === "string"
				? row.projectedSourceFactId
				: null,
		projectedTargetFactId:
			typeof row.projectedTargetFactId === "string"
				? row.projectedTargetFactId
				: null,
		projectedRelationType:
			typeof row.projectedRelationType === "string"
				? row.projectedRelationType
				: null,
	}));
}
