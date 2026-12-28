import type {
	GraphDecision,
	GraphDomain,
	GraphFact,
	GraphKnowledgeEntry,
	GraphTedi,
} from "./projection-records";
import type {
	GraphCapability,
	GraphCapabilityLink,
	GraphDecisionEdge,
	GraphDecisionEdgeRef,
	GraphEntity,
	GraphEntityResolution,
	GraphProject,
	GraphSkill,
	GraphSyncEdge,
	GraphWorkItem,
	GraphWorkItemSource,
} from "./types";

/**
 * Graph write interface — implemented by each driver (neo4j, memgraph, etc.)
 * Separated from GraphClient because sync writes need different operations
 * than read queries.
 */
export interface GraphWriter {
	upsertFact(fact: GraphFact): Promise<void>;
	/** Optional UNWIND path with committed-state verification. */
	upsertFacts?(facts: GraphFact[]): Promise<void>;
	upsertEdge(edge: GraphSyncEdge): Promise<void>;
	/** Optional allowlisted UNWIND path with per-type committed-state verification. */
	upsertEdges?(edges: GraphSyncEdge[]): Promise<void>;
	/** Optional UNWIND path for large decision repair pages. */
	upsertDecisions?(decisions: GraphDecision[]): Promise<void>;
	/**
	 * Materialize decision context without PRECEDED_BY. Baseline repair uses
	 * this before the complete decision manifest exists, then runs one ordered
	 * predecessor pass over the finished manifest.
	 */
	upsertDecisionContexts?(
		decisions: GraphDecision[],
		options?: {
			requireProjectionEpoch?: boolean;
			requireRepairEpoch?: boolean;
		},
	): Promise<void>;
	/**
	 * Rebuild PRECEDED_BY only after the complete decision manifest is present.
	 * Baseline keyset order is unrelated to decision chronology.
	 */
	rebuildDecisionPredecessors?(decisions: GraphDecision[]): Promise<void>;
	upsertDomain(domain: GraphDomain): Promise<void>;
	upsertTedi(tedi: GraphTedi): Promise<void>;
	upsertDecision(decision: GraphDecision): Promise<void>;
	upsertKnowledgeEntry(entry: GraphKnowledgeEntry): Promise<void>;
	upsertSkill(skill: GraphSkill): Promise<void>;
	upsertCapability(capability: GraphCapability): Promise<void>;
	upsertCapabilityLink(link: GraphCapabilityLink): Promise<void>;
	upsertEntity(entity: GraphEntity): Promise<void>;
	/** Work graph: the project anchor and its items, plus attached sources. */
	upsertProject(project: GraphProject): Promise<void>;
	upsertWorkItem(item: GraphWorkItem): Promise<void>;
	upsertWorkItemSource(source: GraphWorkItemSource): Promise<void>;
	upsertEntityResolution(resolution: GraphEntityResolution): Promise<void>;
	/**
	 * Decision graph edges, grouped per edge kind into UNWIND writes. Optional
	 * so writers that do not project the decision graph fail loudly instead
	 * of silently dropping edges.
	 */
	upsertDecisionGraphEdges?(edges: GraphDecisionEdge[]): Promise<void>;
	deleteDecisionGraphEdges?(edges: GraphDecisionEdgeRef[]): Promise<void>;
	deleteCapability(id: string, orgId: string): Promise<void>;
	deleteCapabilityLink(link: GraphCapabilityLink): Promise<void>;
	deleteFact(id: string, orgId: string): Promise<void>;
	deleteEdge(
		sourceFactId: string,
		targetFactId: string,
		relationType: string,
		orgId: string,
	): Promise<void>;
	deleteDomain(id: string, orgId: string): Promise<void>;
	deleteTedi(id: string, orgId: string): Promise<void>;
	deleteDecision(id: string, orgId: string): Promise<void>;
	deleteKnowledgeEntry(id: string, orgId: string): Promise<void>;
	deleteSkill(id: string, orgId: string): Promise<void>;
	deleteEntity(id: string, orgId: string): Promise<void>;
	deleteProject(id: string, orgId: string): Promise<void>;
	deleteWorkItem(id: string, orgId: string): Promise<void>;
	deleteWorkItemSource(id: string, orgId: string): Promise<void>;
	revokeEntityResolution(
		id: string,
		orgId: string,
		validTo: string,
	): Promise<void>;
	upsertTediExpertise(
		tediId: string,
		domainId: string,
		level: string,
		avgConfidence: number,
		orgId: string,
		projectionRepairEpoch?: string,
		projectionEpoch?: string,
	): Promise<void>;
	deleteTediExpertise(
		tediId: string,
		domainId: string,
		orgId: string,
	): Promise<void>;
}

export function requireDecisionGraphWriter<
	Method extends "upsertDecisionGraphEdges" | "deleteDecisionGraphEdges",
>(writer: GraphWriter, method: Method): NonNullable<GraphWriter[Method]> {
	const write = writer[method];
	if (!write) {
		throw new Error(`Graph writer does not support ${method}`);
	}
	return write.bind(writer);
}
