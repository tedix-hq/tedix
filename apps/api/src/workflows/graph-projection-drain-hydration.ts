import type { DbClient } from "@tedix/db/client";
import { hydrateCanonicalGraphProjectionRows } from "@tedix/db/queries/graph-projection/hydration";
import type { GraphProjectionOutboxEvent } from "@tedix/db/schema/graph-projection";
import type {
	GraphCapability,
	GraphCapabilityLink,
	GraphDecision,
	GraphDomain,
	GraphEdge,
	GraphFact,
	GraphKnowledgeEntry,
	GraphDecisionEdge,
	GraphSkill,
	GraphTedi,
	GraphTediExpertise,
	SyncEvent,
	SyncOperation,
} from "../integrations/graph-db/types";

type CanonicalRow = Record<string, unknown>;

function parseJson<T>(value: unknown, fallback: T): T {
	if (value == null) return fallback;
	if (typeof value !== "string") return value as T;
	try {
		return JSON.parse(value) as T;
	} catch {
		return fallback;
	}
}

function deleteOperation(event: GraphProjectionOutboxEvent): SyncOperation {
	switch (event.entityKind) {
		case "fact":
			return "delete_fact";
		case "edge":
			return "delete_edge";
		case "domain":
			return "delete_domain";
		case "tedi":
			return "delete_tedi";
		case "decision":
			return "delete_decision";
		case "knowledge_entry":
			return "delete_knowledge_entry";
		case "skill":
			return "delete_skill";
		case "tedi_expertise":
			return "delete_tedi_expertise";
		case "capability":
			return "delete_capability";
		case "capability_link":
			return "delete_capability_link";
		case "entity":
			return "delete_entity";
		case "entity_resolution":
			return "revoke_entity_resolution";
		case "project":
			return "delete_project";
		case "work_item":
			return "delete_work_item";
		case "work_item_source":
			return "delete_work_item_source";
		case "decision_edge":
			return "delete_decision_graph_edge";
	}
}

function upsertPayload(
	event: GraphProjectionOutboxEvent,
	row: CanonicalRow,
	projectionEpoch: string,
): { op: SyncOperation; id: string; payload: SyncEvent["payload"] } {
	const common = { projectionEpoch };
	switch (event.entityKind) {
		case "fact":
			return {
				op: "upsert_fact",
				id: event.entityId,
				payload: {
					id: String(row.id),
					orgId: String(row.organization_id),
					tediId: (row.tedi_id as string | null) ?? null,
					domainId: (row.domain_id as string | null) ?? null,
					content: String(row.content),
					summary: (row.summary as string | null) ?? null,
					factType: String(row.fact_type),
					confidence: Number(row.confidence ?? 0),
					validTo: (row.valid_to as string | null) ?? null,
					archivedAt: (row.archived_at as string | null) ?? null,
					priority: (row.priority as string | null) ?? null,
					visibility: (row.visibility as string | null) ?? null,
					accessCount: Number(row.access_count ?? 0),
					usageCount: Number(row.usage_count ?? 0),
					createdAt: (row.created_at as string | null) ?? null,
					updatedAt: (row.updated_at as string | null) ?? null,
					...common,
				} as GraphFact,
			};
		case "edge":
			return {
				op: "upsert_edge",
				id: event.entityId,
				payload: {
					orgId: String(row.organization_id),
					sourceFactId: String(row.source_fact_id),
					targetFactId: String(row.target_fact_id),
					relationType: String(row.relation_type) as GraphEdge["relationType"],
					strength: Number(row.strength ?? 0),
					context: (row.context as string | null) ?? null,
					...common,
				} as GraphEdge,
			};
		case "domain":
			return {
				op: "upsert_domain",
				id: event.entityId,
				payload: {
					id: String(row.id),
					orgId: String(row.organization_id),
					name: String(row.name),
					parentId: (row.parent_id as string | null) ?? null,
					description: (row.description as string | null) ?? null,
					...common,
				} as GraphDomain,
			};
		case "tedi":
			return {
				op: "upsert_tedi",
				id: event.entityId,
				payload: {
					id: String(row.id),
					orgId: String(row.organization_id),
					slug: String(row.slug),
					name: String(row.display_name ?? row.name),
					...common,
				} as GraphTedi,
			};
		case "decision":
			return {
				op: "upsert_decision",
				id: event.entityId,
				payload: {
					id: String(row.id),
					tediId: String(row.tedi_id),
					orgId: String(row.org_id),
					action: String(row.action),
					rationale: String(row.rationale),
					category: String(row.category),
					confidence: Number(row.confidence ?? 0),
					outcomeStatus: String(row.outcome_status),
					evidence:
						typeof row.evidence === "string"
							? row.evidence
							: JSON.stringify(row.evidence ?? {}),
					objectiveId: (row.objective_id as string | null) ?? null,
					approvalRequestId: (row.approval_request_id as string | null) ?? null,
					createdAt: String(row.created_at),
					completedAt: (row.completed_at as string | null) ?? null,
					...common,
				} as GraphDecision,
			};
		case "knowledge_entry":
			return {
				op: "upsert_knowledge_entry",
				id: event.entityId,
				payload: {
					id: String(row.id),
					orgId: String(row.organization_id),
					tediId: (row.tedi_id as string | null) ?? null,
					domainId: (row.domain_id as string | null) ?? null,
					title: String(row.title),
					content: String(row.content),
					entryType: String(row.entry_type),
					confidence: Number(row.confidence ?? 0),
					visibility: String(row.visibility),
					revision: Number(row.revision ?? 1),
					sourceFactIds: parseJson<string[]>(row.source_fact_ids, []),
					createdAt: String(row.created_at ?? ""),
					updatedAt: String(row.updated_at ?? ""),
					...common,
				} as GraphKnowledgeEntry,
			};
		case "skill":
			return {
				op: "upsert_skill",
				id: event.entityId,
				payload: {
					id: String(row.id),
					orgId: String(row.organization_id),
					tediId: (row.tedi_id as string | null) ?? null,
					domainId: (row.domain_id as string | null) ?? null,
					title: String(row.title),
					content: String(row.content),
					visibility: String(row.visibility),
					slug: (row.slug as string | null) ?? null,
					successCount: Number(row.success_count ?? 0),
					failureCount: Number(row.failure_count ?? 0),
					revision: Number(row.revision ?? 1),
					createdAt: String(row.created_at ?? ""),
					updatedAt: String(row.updated_at ?? ""),
					...common,
				} as GraphSkill,
			};
		case "tedi_expertise":
			return {
				op: "upsert_tedi_expertise",
				id: event.entityId,
				payload: {
					tediId: String(row.tedi_id),
					domainId: String(row.domain_id),
					level: String(row.expertise_level),
					avgConfidence: Number(row.avg_confidence ?? 0),
					...common,
				} as GraphTediExpertise,
			};
		case "capability":
			return {
				op: "upsert_capability",
				id: event.entityId,
				payload: {
					id: String(row.id),
					orgId: String(row.organization_id),
					parentId: (row.parent_id as string | null) ?? null,
					name: String(row.name),
					slug: String(row.slug),
					valueStream: (row.value_stream as string | null) ?? null,
					paceLayer: String(row.pace_layer),
					maturityScore:
						row.maturity_score == null ? null : Number(row.maturity_score),
					status: String(row.status),
					...common,
				} as GraphCapability,
			};
		case "capability_link":
			return {
				op: "upsert_capability_link",
				id: event.entityId,
				payload: {
					capabilityId: String(row.capability_id),
					orgId: String(row.organization_id),
					entityKind: String(
						row.entity_kind,
					) as GraphCapabilityLink["entityKind"],
					entityId: String(row.entity_id),
					...common,
				} as GraphCapabilityLink,
			};
		case "decision_edge":
			return {
				op: "upsert_decision_graph_edge",
				id: event.entityId,
				payload: {
					id: String(row.id),
					orgId: String(row.org_id),
					kind: String(row.kind) as GraphDecisionEdge["kind"],
					fromKind: String(row.from_kind) as GraphDecisionEdge["fromKind"],
					fromId: String(row.from_id),
					toKind: String(row.to_kind) as GraphDecisionEdge["toKind"],
					toId: String(row.to_id),
					confidence: Number(row.confidence ?? 1),
					note: (row.note as string | null) ?? null,
					occurredAt: (row.occurred_at as string | null) ?? null,
					...common,
				} as GraphDecisionEdge,
			};
		case "entity":
		case "entity_resolution":
		// Work-graph kinds are materialized by the repair sweep with a complete
		// payload; this incremental path has nothing to hydrate them from.
		case "project":
		case "work_item":
		case "work_item_source":
			throw new Error(
				`Entity projection kind ${event.entityKind} requires governed hydration`,
			);
	}
}

function entityDeleteEvent(event: GraphProjectionOutboxEvent): SyncEvent {
	if (event.entityKind === "entity") {
		return {
			op: "delete_entity",
			id: event.entityId,
			orgId: event.organizationId,
			timestamp: Date.parse(event.createdAt) || Date.now(),
		};
	}
	const payload = event.payload ?? {};
	const validTo =
		typeof payload.validTo === "string" && payload.validTo.length > 0
			? payload.validTo
			: event.createdAt;
	return {
		op: "revoke_entity_resolution",
		id: event.entityId,
		orgId: event.organizationId,
		timestamp: Date.parse(event.createdAt) || Date.now(),
		payload: { validTo },
	};
}

async function hydrateEntityProjectionEvent(
	db: DbClient,
	event: GraphProjectionOutboxEvent,
	projectionEpoch: string,
): Promise<SyncEvent> {
	if (
		event.entityKind !== "entity" &&
		event.entityKind !== "entity_resolution"
	) {
		throw new Error(`Unsupported entity projection kind: ${event.entityKind}`);
	}
	if (event.operation === "delete") return entityDeleteEvent(event);
	const { hydrateMemoryEntityProjectionEvent } =
		await import("../services/graph-projection-entities");
	const hydrated = await hydrateMemoryEntityProjectionEvent(db, event);
	if (!hydrated?.payload) {
		// An upsert whose canonical row disappeared is the final delete state.
		return entityDeleteEvent(event);
	}
	return {
		...hydrated,
		payload: {
			...(hydrated.payload as unknown as Record<string, unknown>),
			projectionEpoch,
		} as SyncEvent["payload"],
	};
}

export async function hydrateGraphProjectionBatch(
	db: DbClient,
	events: GraphProjectionOutboxEvent[],
	projectionEpoch: string,
): Promise<SyncEvent[]> {
	const coreEvents = events.filter(
		(event) =>
			event.entityKind !== "entity" && event.entityKind !== "entity_resolution",
	);
	const results =
		coreEvents.length === 0
			? []
			: await hydrateCanonicalGraphProjectionRows(db, coreEvents);
	let coreIndex = 0;
	const hydratedEvents = await Promise.all(
		events.map(async (event) => {
			if (
				event.entityKind === "entity" ||
				event.entityKind === "entity_resolution"
			) {
				return hydrateEntityProjectionEvent(db, event, projectionEpoch);
			}
			const row = results[coreIndex++] ?? null;
			if (event.operation === "delete" || !row) {
				const hint = event.payload ?? {};
				const edgeHint = hint as {
					sourceFactId?: string;
					targetFactId?: string;
					relationType?: string;
				};
				const id =
					event.entityKind === "edge" &&
					edgeHint.sourceFactId &&
					edgeHint.targetFactId &&
					edgeHint.relationType
						? `${edgeHint.sourceFactId}:${edgeHint.targetFactId}:${edgeHint.relationType}`
						: event.entityId;
				return {
					op: deleteOperation(event),
					id,
					orgId: event.organizationId,
					timestamp: Date.parse(event.createdAt),
					payload: hint as unknown as SyncEvent["payload"],
				};
			}
			const hydrated = upsertPayload(event, row, projectionEpoch);
			return {
				...hydrated,
				orgId: event.organizationId,
				timestamp: Date.parse(event.createdAt),
			};
		}),
	);
	const organizationId = events[0]?.organizationId;
	if (!organizationId) return hydratedEvents;
	// Same safety net the service drain uses: an edge whose endpoint Fact is not
	// in Neo4j yet cannot merge, and the endpoint's own event may sit far later
	// in the sequence. processProjectionBatch writes nodes before relationships,
	// so carrying the endpoints in the batch makes the edge satisfiable. Without
	// this the edge fails, is retried, and is finally poisoned and skipped —
	// which no longer deadlocks the organization but does silently drop the edge.
	const { edgeEndpointFactEvents } =
		await import("../services/graph-projection-hydrate");
	const endpoints = await edgeEndpointFactEvents(
		db,
		organizationId,
		hydratedEvents,
		projectionEpoch,
	);
	return endpoints.length === 0
		? hydratedEvents
		: [...endpoints, ...hydratedEvents];
}
