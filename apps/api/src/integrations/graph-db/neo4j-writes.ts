import type { HttpClient } from "./neo4j-http";
import type { AdoptUnownedLegacyNodes } from "./neo4j-params";
import { createNeo4jEntityWrites } from "./neo4j-writes-entities";
import { createNeo4jMaintenanceWrites } from "./neo4j-writes-maintenance";
import { createNeo4jRelationshipWrites } from "./neo4j-writes-relationships";
import type { GraphWriter } from "./graph-writer";

type DecisionWriter = Pick<
	GraphWriter,
	| "upsertDecisionContexts"
	| "upsertDecisions"
	| "rebuildDecisionPredecessors"
	| "upsertDecision"
	| "upsertEntity"
	| "upsertEntityResolution"
	| "upsertDecisionGraphEdges"
	| "deleteDecision"
	| "deleteEntity"
	| "revokeEntityResolution"
	| "deleteDecisionGraphEdges"
>;

export function createNeo4jWrites(
	http: HttpClient,
	adoptUnownedLegacyNodes: AdoptUnownedLegacyNodes,
	decisions: DecisionWriter,
): GraphWriter {
	return {
		...decisions,
		...createNeo4jEntityWrites(http, adoptUnownedLegacyNodes),
		...createNeo4jRelationshipWrites(http, adoptUnownedLegacyNodes),
		...createNeo4jMaintenanceWrites(http),
	};
}
