import type { GraphProjectionOutboxEvent } from "@tedix/db/schema/graph-projection";
import type {
	GraphCapabilityLink,
	GraphDecisionEdge,
	GraphEdge,
	SyncEvent,
	SyncOperation,
} from "../integrations/graph-db/types";
import {
	graphFactArchivedAt,
	syncEvent,
} from "../services/graph-canonical-mapping";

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

type DeleteOperation = Extract<
	SyncOperation,
	`delete_${string}` | "revoke_entity_resolution"
>;

function deleteOperation(event: GraphProjectionOutboxEvent): DeleteOperation {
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

export function upsertEvent(
	event: GraphProjectionOutboxEvent,
	row: CanonicalRow,
	projectionEpoch: string,
): SyncEvent {
	const common = { projectionEpoch };
	switch (event.entityKind) {
		case "fact":
			return syncEvent(event, "upsert_fact", {
				id: String(row.id),
				orgId: String(row.organization_id),
				tediId: (row.tedi_id as string | null) ?? null,
				domainId: (row.domain_id as string | null) ?? null,
				content: String(row.content),
				summary: (row.summary as string | null) ?? null,
				factType: String(row.fact_type),
				confidence: Number(row.confidence ?? 0),
				validTo: (row.valid_to as string | null) ?? null,
				archivedAt: graphFactArchivedAt({
					archivedAt: (row.archived_at as string | null) ?? null,
					validTo: (row.valid_to as string | null) ?? null,
					updatedAt: (row.updated_at as string | null) ?? null,
					createdAt: (row.created_at as string | null) ?? null,
					reviewStatus: row.review_status as string | null,
					topicKey: row.topic_key as string | null,
				}),
				priority: (row.priority as string | null) ?? null,
				visibility: (row.visibility as string | null) ?? null,
				accessCount: Number(row.access_count ?? 0),
				usageCount: Number(row.usage_count ?? 0),
				createdAt: (row.created_at as string | null) ?? null,
				updatedAt: (row.updated_at as string | null) ?? null,
				...common,
			});
		case "edge":
			return syncEvent(event, "upsert_edge", {
				orgId: String(row.organization_id),
				sourceFactId: String(row.source_fact_id),
				targetFactId: String(row.target_fact_id),
				relationType: String(row.relation_type) as GraphEdge["relationType"],
				strength: Number(row.strength ?? 0),
				context: (row.context as string | null) ?? null,
				...common,
			});
		case "domain":
			return syncEvent(event, "upsert_domain", {
				id: String(row.id),
				orgId: String(row.organization_id),
				name: String(row.name),
				parentId: (row.parent_id as string | null) ?? null,
				description: (row.description as string | null) ?? null,
				...common,
			});
		case "tedi":
			return syncEvent(event, "upsert_tedi", {
				id: String(row.id),
				orgId: String(row.organization_id),
				slug: String(row.slug),
				name: String(row.display_name ?? row.name),
				...common,
			});
		case "decision":
			return syncEvent(event, "upsert_decision", {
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
			});
		case "knowledge_entry":
			return syncEvent(event, "upsert_knowledge_entry", {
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
			});
		case "skill":
			return syncEvent(event, "upsert_skill", {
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
			});
		case "tedi_expertise":
			return syncEvent(event, "upsert_tedi_expertise", {
				tediId: String(row.tedi_id),
				domainId: String(row.domain_id),
				level: String(row.expertise_level),
				avgConfidence: Number(row.avg_confidence ?? 0),
				...common,
			});
		case "capability":
			return syncEvent(event, "upsert_capability", {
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
			});
		case "capability_link":
			return syncEvent(event, "upsert_capability_link", {
				capabilityId: String(row.capability_id),
				orgId: String(row.organization_id),
				entityKind: String(
					row.entity_kind,
				) as GraphCapabilityLink["entityKind"],
				entityId: String(row.entity_id),
				...common,
			});
		case "decision_edge":
			return syncEvent(event, "upsert_decision_graph_edge", {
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
			});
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

export function entityDeleteEvent(
	event: GraphProjectionOutboxEvent,
): SyncEvent {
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

export function coreDeleteEvent(event: GraphProjectionOutboxEvent): SyncEvent {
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
		payload: hint,
	};
}
