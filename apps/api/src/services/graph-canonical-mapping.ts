import { isUnapprovedRule } from "@tedix/db/schema/memory-fact-policy";
import type { GraphProjectionOutboxEvent } from "@tedix/db/schema/graph-projection";
import type { memoryDomains, memoryFacts } from "@tedix/db/schema/memory-facts";
import type { memoryEdges } from "@tedix/db/schema/memory-edges";
import type {
	GraphDomain,
	GraphFact,
} from "../integrations/graph-db/projection-records";
import type {
	GraphDecisionEdge,
	GraphSyncEdge,
	SyncEvent,
} from "../integrations/graph-db/types";

function asObject(value: unknown): Record<string, unknown> {
	return value && typeof value === "object"
		? (value as Record<string, unknown>)
		: {};
}

export function stringField(
	value: unknown,
	field: string,
	options?: { nullable?: boolean },
): string | null {
	const candidate = asObject(value)[field];
	if (typeof candidate === "string" && candidate.length > 0) return candidate;
	if (options?.nullable && (candidate === null || candidate === undefined)) {
		return null;
	}
	throw new Error(`Graph projection tombstone is missing ${field}`);
}

export function graphFactFromCanonical(
	fact: typeof memoryFacts.$inferSelect,
): GraphFact {
	// Every graph read skips archived facts before its limit. A rule no one
	// approved is sent as one; approving it sends the fact again as current.
	const heldBack =
		fact.validTo === null && isUnapprovedRule(fact)
			? (fact.updatedAt ?? fact.createdAt ?? new Date(0).toISOString())
			: null;
	return {
		id: fact.id,
		orgId: fact.organizationId,
		tediId: fact.tediId ?? null,
		domainId: fact.domainId ?? null,
		content: fact.content,
		summary: fact.summary ?? null,
		factType: fact.factType,
		confidence: fact.confidence,
		validTo: fact.validTo ?? null,
		archivedAt: fact.archivedAt ?? heldBack,
		priority: fact.priority ?? null,
		visibility: fact.visibility ?? null,
		accessCount: fact.accessCount,
		usageCount: fact.usageCount,
		createdAt: fact.createdAt ?? null,
		updatedAt: fact.updatedAt ?? fact.createdAt ?? null,
	};
}

export function graphDomainFromCanonical(
	domain: typeof memoryDomains.$inferSelect,
): GraphDomain {
	return {
		id: domain.id,
		orgId: domain.organizationId,
		name: domain.name,
		parentId: domain.parentId ?? null,
		description: domain.description ?? null,
	};
}

export function graphEdgeFromCanonical(
	edge: typeof memoryEdges.$inferSelect & { organizationId: string },
): GraphSyncEdge {
	return {
		id: edge.id,
		orgId: edge.organizationId,
		sourceFactId: edge.sourceFactId,
		targetFactId: edge.targetFactId,
		relationType: edge.relationType,
		strength: edge.strength,
		context: edge.context ?? null,
		updatedAt: edge.createdAt ?? null,
	};
}

export function syncEvent(
	event: GraphProjectionOutboxEvent,
	op: SyncEvent["op"],
	payload?: SyncEvent["payload"],
): SyncEvent {
	return {
		op,
		id: event.entityId,
		orgId: event.organizationId,
		timestamp: Date.parse(event.createdAt) || Date.now(),
		...(payload ? { payload } : {}),
	};
}

export function deleteEventFor(event: GraphProjectionOutboxEvent): SyncEvent {
	switch (event.entityKind) {
		case "fact":
			return syncEvent(event, "delete_fact");
		case "edge": {
			const payload = event.payload;
			const edge: GraphSyncEdge = {
				id: event.entityId,
				orgId: event.organizationId,
				sourceFactId: stringField(payload, "sourceFactId")!,
				targetFactId: stringField(payload, "targetFactId")!,
				relationType: stringField(
					payload,
					"relationType",
				)! as GraphSyncEdge["relationType"],
				strength: 0,
				context: null,
				updatedAt: event.createdAt,
			};
			return syncEvent(event, "delete_edge", edge);
		}
		case "domain":
			return syncEvent(event, "delete_domain");
		case "tedi":
			return syncEvent(event, "delete_tedi");
		case "decision":
			return syncEvent(event, "delete_decision");
		case "knowledge_entry":
			return syncEvent(event, "delete_knowledge_entry");
		case "skill":
			return syncEvent(event, "delete_skill");
		case "tedi_expertise":
			return syncEvent(event, "delete_tedi_expertise", {
				orgId: event.organizationId,
				tediId: stringField(event.payload, "tediId")!,
				domainId: stringField(event.payload, "domainId")!,
				level: "novice",
				avgConfidence: 0,
			});
		case "capability":
			return syncEvent(event, "delete_capability");
		case "capability_link":
			return syncEvent(event, "delete_capability_link", {
				orgId: event.organizationId,
				capabilityId: stringField(event.payload, "capabilityId")!,
				entityKind: stringField(event.payload, "entityKind")! as
					| "skill"
					| "app"
					| "tedi"
					| "objective",
				entityId: stringField(event.payload, "entityId")!,
			});
		case "entity":
			return syncEvent(event, "delete_entity");
		case "entity_resolution": {
			// The review timestamp is the canonical bitemporal cutoff. Keep the
			// event timestamp fallback for tombstones emitted before validTo was
			// added to the payload.
			const validTo =
				stringField(event.payload, "validTo", { nullable: true }) ??
				event.createdAt;
			return syncEvent(event, "revoke_entity_resolution", { validTo });
		}
		case "project":
			return syncEvent(event, "delete_project", undefined);
		case "work_item":
			return syncEvent(event, "delete_work_item", undefined);
		case "work_item_source":
			return syncEvent(event, "delete_work_item_source", undefined);
		case "decision_edge":
			// The delete trigger writes the endpoints into the tombstone payload.
			return syncEvent(
				event,
				"delete_decision_graph_edge",
				event.payload as unknown as GraphDecisionEdge,
			);
		default:
			throw new Error(
				`Unsupported graph projection delete kind: ${event.entityKind satisfies never}`,
			);
	}
}
