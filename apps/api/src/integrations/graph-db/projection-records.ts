/**
 * Projection generation and repair marks carried by hydrated outbox events.
 *
 * `projectionEpoch` is the stable graph generation used by the production
 * mark/sweep. `projectionRepairEpoch` is the short-lived full-repair mark.
 * Writers preserve an existing mark when either optional value is omitted.
 */
export interface GraphProjectionStamped {
	projectionEpoch?: string;
	projectionRepairEpoch?: string;
}

export interface GraphFact extends GraphProjectionStamped {
	id: string;
	orgId: string;
	tediId: string | null;
	domainId: string | null;
	content: string;
	summary: string | null;
	factType: string;
	confidence: number;
	validTo: string | null;
	archivedAt: string | null;
	priority: string | null;
	visibility: string | null;
	accessCount: number;
	usageCount: number;
	createdAt: string | null;
	updatedAt: string | null;
}

export interface GraphDomain extends GraphProjectionStamped {
	id: string;
	orgId: string;
	name: string;
	parentId: string | null;
	description: string | null;
}

export interface GraphTedi extends GraphProjectionStamped {
	id: string;
	orgId: string;
	slug: string;
	name: string;
}

export interface GraphDecision extends GraphProjectionStamped {
	id: string;
	tediId: string;
	orgId: string;
	action: string;
	rationale: string;
	category: string;
	confidence: number;
	outcomeStatus: string;
	evidence: string;
	objectiveId?: string | null;
	approvalRequestId?: string | null;
	createdAt: string;
	completedAt: string | null;
}

export interface GraphKnowledgeEntry extends GraphProjectionStamped {
	id: string;
	orgId: string;
	tediId: string | null;
	domainId: string | null;
	title: string;
	content: string;
	entryType: string;
	confidence: number;
	visibility: string;
	revision?: number;
	sourceFactIds?: string[] | null;
	createdAt: string;
	updatedAt: string;
}

export interface GraphTediExpertise extends GraphProjectionStamped {
	/** May be omitted when the canonical SyncEvent envelope supplies tenant scope. */
	orgId?: string;
	tediId: string;
	domainId: string;
	level: string;
	avgConfidence: number;
}
