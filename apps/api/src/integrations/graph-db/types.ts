/**
 * Graph DB Types
 *
 * Types for the Neo4j context-graph projection.
 * D1 remains canonical; these shapes describe the read-optimized graph view
 * used by decision provenance, traversal, influence, and visualization.
 */

import type {
	DecisionGraphEdgeKind,
	DecisionGraphNodeKind,
} from "@tedix/api-contract/schemas/decision-graph";
import type {
	GraphDecision,
	GraphDomain,
	GraphFact,
	GraphKnowledgeEntry,
	GraphProjectionStamped,
	GraphTedi,
	GraphTediExpertise,
} from "./projection-records";

// ============================================================================
// Node Types (mirrors D1 schema, subset of fields relevant to graph ops)
// ============================================================================

export interface GraphSkill extends GraphProjectionStamped {
	id: string;
	orgId: string;
	tediId: string | null;
	domainId: string | null;
	title: string;
	content: string;
	visibility: string;
	slug?: string | null;
	successCount?: number;
	failureCount?: number;
	revision: number;
	createdAt: string;
	updatedAt: string;
}

/**
 * Business capability node (org_capabilities projection — flywheel P5 #2).
 * D1 stays canonical; archive is projected as status, not deletion.
 */
export interface GraphCapability extends GraphProjectionStamped {
	id: string;
	orgId: string;
	parentId: string | null;
	name: string;
	slug: string;
	valueStream: string | null;
	paceLayer: string;
	maturityScore: number | null;
	status: string;
}

/**
 * Project node (`projects` projection). Groups an area or engagement, such as
 * the client engagement in "how is ACME going?".
 */
export interface GraphProject extends GraphProjectionStamped {
	id: string;
	orgId: string;
	key: string;
	name: string;
	status: string;
	leadTediId: string | null;
	objectiveId: string | null;
}

/**
 * Work Item node (`work_items` projection). Materialized with
 * `(:WorkItem)-[:IN_PROJECT]->(:Project)` so the work graph becomes traversable
 * beside the cognitive one — the join that previously existed only in D1.
 *
 * Deliberately NOT the full row: title/disposition/work kind/priority are what
 * a traversal filters on. Description, metadata, and attempt runtime stay in D1, which remains
 * canonical.
 */
export interface GraphWorkItem extends GraphProjectionStamped {
	id: string;
	orgId: string;
	title: string;
	workKind: string;
	disposition: string;
	priority: string;
	projectId: string | null;
	parentWorkItemId: string | null;
	assigneeTediId: string | null;
	objectiveId: string | null;
}

/**
 * External source attached to work (`work_item_sources` projection). Identity
 * only — provider, external id, url, title, freshness state — never source
 * content.
 */
export interface GraphWorkItemSource extends GraphProjectionStamped {
	id: string;
	orgId: string;
	provider: string;
	externalId: string;
	kind: string;
	state: string;
	title: string | null;
	externalUrl: string | null;
	projectId: string | null;
	workItemId: string | null;
}

/**
 * Decision graph edge (`decision_edges` projection). Materialized as
 * `(:DecisionNode)-[:DG_<KIND>]->(:DecisionNode)`, where a node is keyed by
 * `(orgId, key = "<kind>:<id>")`. These labels and relationship types are
 * outside the managed epoch sweep: the projection is incremental only, and a
 * delete tombstone carries the endpoints.
 */
export interface GraphDecisionEdge extends GraphProjectionStamped {
	id: string;
	orgId: string;
	kind: DecisionGraphEdgeKind;
	fromKind: DecisionGraphNodeKind;
	fromId: string;
	toKind: DecisionGraphNodeKind;
	toId: string;
	confidence: number;
	note: string | null;
	occurredAt: string | null;
}

/** A deleted edge: its tombstone has no confidence, note or time. */
export type GraphDecisionEdgeRef = Omit<
	GraphDecisionEdge,
	"confidence" | "note" | "occurredAt"
> &
	Partial<GraphDecisionEdge>;

/**
 * Capability↔entity link (capability_links projection). Materialized as
 * `(entity)-[:SUPPORTS]->(:Capability)` with the entity label derived from
 * entityKind (Skill/App/Tedi/Objective).
 */
export interface GraphCapabilityLink extends GraphProjectionStamped {
	capabilityId: string;
	orgId: string;
	entityKind: "skill" | "app" | "tedi" | "external_agent" | "objective";
	entityId: string;
}

/**
 * Canonical entity identity projected from D1. Entity merging is represented
 * as lifecycle state; Neo4j never decides or performs an irreversible merge.
 */
export interface GraphEntity extends GraphProjectionStamped {
	id: string;
	orgId: string;
	entityType: string;
	displayName: string;
	normalizedName: string;
	status: string;
	mergedIntoEntityId: string | null;
	version: number;
	updatedAt: string;
}

/**
 * One governed mention -> entity resolution decision. Revocation preserves the
 * node and closes validity instead of erasing the adjudication trail.
 */
export interface GraphEntityResolution extends GraphProjectionStamped {
	id: string;
	orgId: string;
	mentionId: string;
	factId: string | null;
	entityId: string;
	decisionId: string | null;
	confidence: number;
	validFrom: string;
	validTo: string | null;
	status: string;
}

// ============================================================================
// Edge / Relationship Types
// ============================================================================

export type FactRelationType =
	| "caused_by"
	| "contradicts"
	| "supersedes"
	| "applies_to"
	| "learned_from"
	| "requires"
	| "related_to"
	| "promoted_from";

export interface GraphEdge {
	/** Required for writes; read results omit it. */
	orgId?: string;
	sourceFactId: string;
	targetFactId: string;
	relationType: FactRelationType;
	strength: number;
	context: string | null;
}

/**
 * Projection writes require explicit tenant scope and canonical edge identity.
 * Read-side `GraphEdge` stays transport-neutral; only writes use this shape.
 */
export interface GraphSyncEdge extends GraphEdge, GraphProjectionStamped {
	id: string;
	orgId: string;
	updatedAt: string | null;
}

// ============================================================================
// Query Result Types
// ============================================================================

export interface SimilarFact {
	factId: string;
	score: number;
	source: "structural" | "semantic" | "hybrid";
}

export interface SimilarDecision {
	decisionId: string;
	action: string;
	rationale: string;
	outcomeStatus: string;
	confidence: number;
	score: number;
}

export interface GraphPath {
	factIds: string[];
	relationTypes: string[];
	hops: number;
}

export interface CausalChain {
	decisionId: string;
	nodes: Array<{
		id: string;
		type: "decision" | "fact";
		label: string;
		depth: number;
	}>;
	edges: Array<{
		source: string;
		target: string;
		relationType: string;
	}>;
}

export interface Community {
	communityId: number;
	factIds: string[];
	size: number;
	dominantDomain: string | null;
}

export interface InfluenceScore {
	factId: string;
	pageRank: number;
	summary: string | null;
	factType: string;
}

export interface TraversalResult {
	facts: Map<string, { fact: GraphFact; depth: number }>;
	edges: GraphEdge[];
}

// ============================================================================
// Visualization Types (for Tedix OS dashboard)
// ============================================================================

export interface GraphVisualizationNode {
	id: string;
	label: string;
	type:
		| "fact"
		| "decision"
		| "domain"
		| "tedi"
		| "skill"
		| "knowledge_entry"
		| "outcome"
		| "objective"
		| "approval_request";
	properties: Record<string, unknown>;
}

export interface GraphVisualizationEdge {
	source: string;
	target: string;
	type: string;
	properties: Record<string, unknown>;
}

export interface GraphVisualizationData {
	nodes: GraphVisualizationNode[];
	edges: GraphVisualizationEdge[];
}

export interface VisualizationParams {
	orgId: string;
	tediId?: string;
	domainId?: string;
	centerFactId?: string;
	depth?: number;
	maxNodes?: number;
}

// ============================================================================
// Sync Types
// ============================================================================

/** The stored outbox hint of a deleted row. Its fields are read with a check. */
export type GraphTombstone = Readonly<Record<string, unknown>>;

/**
 * What each operation carries. An upsert has the full record, so the consumer
 * does not read the row again.
 */
interface SyncPayloads {
	upsert_fact: GraphFact;
	// Edges may omit write metadata because the event envelope already carries
	// id/orgId. The consumer normalizes them to GraphSyncEdge before a write.
	upsert_edge: GraphEdge & Partial<GraphSyncEdge>;
	upsert_domain: GraphDomain;
	upsert_tedi: GraphTedi;
	upsert_decision: GraphDecision;
	upsert_knowledge_entry: GraphKnowledgeEntry;
	upsert_skill: GraphSkill;
	upsert_tedi_expertise: GraphTediExpertise;
	upsert_capability: GraphCapability;
	upsert_capability_link: GraphCapabilityLink;
	upsert_entity: GraphEntity;
	upsert_entity_resolution: GraphEntityResolution;
	upsert_project: GraphProject;
	upsert_work_item: GraphWorkItem;
	upsert_work_item_source: GraphWorkItemSource;
	upsert_decision_graph_edge: GraphDecisionEdge;
	delete_fact: GraphTombstone;
	delete_edge: GraphTombstone;
	delete_domain: GraphTombstone;
	delete_tedi: GraphTombstone;
	delete_decision: GraphTombstone;
	delete_knowledge_entry: GraphTombstone;
	delete_skill: GraphTombstone;
	delete_tedi_expertise: GraphTombstone;
	delete_capability: GraphTombstone;
	delete_capability_link: GraphTombstone;
	delete_entity: GraphTombstone;
	delete_project: GraphTombstone;
	delete_work_item: GraphTombstone;
	delete_work_item_source: GraphTombstone;
	delete_decision_graph_edge: GraphTombstone;
	revoke_entity_resolution: GraphTombstone;
}

export type SyncOperation = keyof SyncPayloads;

export interface SyncEventOf<Op extends SyncOperation> {
	op: Op;
	id: string;
	orgId: string;
	timestamp: number;
	payload?: SyncPayloads[Op];
}

/** One event per operation, so checking `op` also settles the payload's type. */
export type SyncEvent = {
	[Op in SyncOperation]: SyncEventOf<Op>;
}[SyncOperation];

// ============================================================================
// Client Configuration
// ============================================================================

export interface GraphDbConfig {
	/** Connection URI (e.g. neo4j+s://xxx.databases.neo4j.io) */
	uri: string;
	/** Auth username */
	user: string;
	/** Auth password */
	password: string;
	/** Database name (default: neo4j) */
	database?: string;
}
