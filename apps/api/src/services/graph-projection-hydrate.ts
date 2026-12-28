import type { DbClient } from "@tedix/db/client";
import { getDecisionEdgeForProjection } from "@tedix/db/queries/decision-edges";
import {
	getProjectionDecision,
	getProjectionDomain,
	getProjectionEdge,
	getProjectionFact,
	getProjectionKnowledgeEntry,
	getProjectionTedi,
	listProjectionFactsByIds,
} from "@tedix/db/queries/graph-projection-read-model/entities";
import {
	getProjectionCapability,
	getProjectionCapabilityLink,
	getProjectionExpertise,
	getProjectionSkill,
} from "@tedix/db/queries/graph-projection-read-model/skills";
import type { GraphProjectionOutboxEvent } from "@tedix/db/schema/graph-projection";
import { stampSyncEvent } from "../integrations/graph-db/sync-event-payload";
import type { SyncEvent } from "../integrations/graph-db/types";
import {
	deleteEventFor,
	graphDomainFromCanonical,
	graphEdgeFromCanonical,
	graphFactFromCanonical,
	stringField,
	syncEvent,
} from "./graph-canonical-mapping";
import { GraphProjectionHydrationError } from "./graph-projection-drain-engine";

export type GraphProjectionExtensionHydrator = (
	db: DbClient,
	event: GraphProjectionOutboxEvent,
) => Promise<SyncEvent | null>;

async function hydrateCoreProjectionEvent(
	db: DbClient,
	event: GraphProjectionOutboxEvent,
): Promise<SyncEvent | null> {
	const orgId = event.organizationId;
	switch (event.entityKind) {
		case "fact": {
			const row = await getProjectionFact(db, {
				organizationId: orgId,
				entityId: event.entityId,
			});
			return row
				? syncEvent(event, "upsert_fact", graphFactFromCanonical(row))
				: null;
		}
		case "edge": {
			const row = await getProjectionEdge(db, {
				organizationId: orgId,
				entityId: event.entityId,
			});
			return row
				? syncEvent(event, "upsert_edge", graphEdgeFromCanonical(row))
				: null;
		}
		case "domain": {
			const row = await getProjectionDomain(db, {
				organizationId: orgId,
				entityId: event.entityId,
			});
			return row
				? syncEvent(event, "upsert_domain", graphDomainFromCanonical(row))
				: null;
		}
		case "tedi": {
			const row = await getProjectionTedi(db, {
				organizationId: orgId,
				entityId: event.entityId,
			});
			return row
				? syncEvent(event, "upsert_tedi", {
						id: row.id,
						orgId: row.organizationId,
						slug: row.slug,
						name: row.name,
					})
				: null;
		}
		case "decision": {
			const row = await getProjectionDecision(db, {
				organizationId: orgId,
				entityId: event.entityId,
			});
			return row
				? syncEvent(event, "upsert_decision", {
						id: row.id,
						tediId: row.tediId,
						orgId: row.orgId,
						action: row.action,
						rationale: row.rationale,
						category: row.category,
						confidence: row.confidence,
						outcomeStatus: row.outcomeStatus,
						evidence: JSON.stringify(row.evidence ?? {}),
						objectiveId: row.objectiveId ?? null,
						approvalRequestId: row.approvalRequestId ?? null,
						createdAt: row.createdAt,
						completedAt: row.completedAt ?? null,
					})
				: null;
		}
		case "knowledge_entry": {
			const row = await getProjectionKnowledgeEntry(db, {
				organizationId: orgId,
				entityId: event.entityId,
			});
			return row
				? syncEvent(event, "upsert_knowledge_entry", {
						id: row.id,
						orgId: row.organizationId,
						tediId: row.tediId ?? null,
						domainId: row.domainId ?? null,
						title: row.title,
						content: row.content,
						entryType: row.entryType,
						confidence: row.confidence,
						visibility: row.visibility,
						revision: row.revision,
						sourceFactIds: row.sourceFactIds ?? null,
						createdAt: row.createdAt ?? event.createdAt,
						updatedAt: row.updatedAt ?? row.createdAt ?? event.createdAt,
					})
				: null;
		}
		case "skill": {
			const row = await getProjectionSkill(db, {
				organizationId: orgId,
				entityId: event.entityId,
			});
			return row
				? syncEvent(event, "upsert_skill", {
						id: row.id,
						orgId: row.organizationId,
						tediId: row.tediId ?? null,
						domainId: row.domainId ?? null,
						title: row.title,
						content: row.content,
						visibility: row.visibility,
						slug: row.slug ?? null,
						successCount: row.successCount,
						failureCount: row.failureCount,
						revision: row.revision,
						createdAt: row.createdAt ?? event.createdAt,
						updatedAt: row.updatedAt ?? row.createdAt ?? event.createdAt,
					})
				: null;
		}
		case "tedi_expertise": {
			const row = await getProjectionExpertise(db, {
				organizationId: orgId,
				entityId: event.entityId,
			});
			return row
				? syncEvent(event, "upsert_tedi_expertise", {
						orgId,
						tediId: row.tediId,
						domainId: row.domainId,
						level: row.level,
						avgConfidence: row.avgConfidence,
					})
				: null;
		}
		case "capability": {
			const row = await getProjectionCapability(db, {
				organizationId: orgId,
				entityId: event.entityId,
			});
			return row
				? syncEvent(event, "upsert_capability", {
						id: row.id,
						orgId: row.organizationId,
						parentId: row.parentId ?? null,
						name: row.name,
						slug: row.slug,
						valueStream: row.valueStream ?? null,
						paceLayer: row.paceLayer,
						maturityScore: row.maturityScore ?? null,
						status: row.status,
					})
				: null;
		}
		case "capability_link": {
			const row = await getProjectionCapabilityLink(db, {
				organizationId: orgId,
				entityId: event.entityId,
			});
			return row
				? syncEvent(event, "upsert_capability_link", {
						orgId: row.organizationId,
						capabilityId: row.capabilityId,
						entityKind: row.entityKind,
						entityId: row.entityId,
					})
				: null;
		}
		case "decision_edge": {
			const row = await getDecisionEdgeForProjection(db, {
				organizationId: orgId,
				edgeId: event.entityId,
			});
			return row
				? syncEvent(event, "upsert_decision_graph_edge", {
						id: row.id,
						orgId: row.orgId,
						kind: row.kind,
						fromKind: row.fromKind,
						fromId: row.fromId,
						toKind: row.toKind,
						toId: row.toId,
						confidence: row.confidence,
						note: row.note,
						occurredAt: row.occurredAt,
					})
				: null;
		}
		case "entity":
		case "entity_resolution":
		// Work-graph kinds are materialized by the repair sweep, which already
		// carries the full payload; there is no incremental outbox producer to
		// re-hydrate from.
		case "project":
		case "work_item":
		case "work_item_source":
			return null;
		default:
			throw new Error(
				`Unsupported graph projection entity kind: ${event.entityKind satisfies never}`,
			);
	}
}

function stampDirectDrainUpsert(
	event: SyncEvent,
	projectionEpoch: string,
): SyncEvent {
	if (!event.op.startsWith("upsert_")) return event;
	if (!event.payload) {
		throw new Error(`${event.op} requires a canonical projection payload`);
	}
	return stampSyncEvent(event, { projectionEpoch });
}

export async function hydrateGraphProjectionEvent(
	db: DbClient,
	event: GraphProjectionOutboxEvent,
	projectionEpoch: string,
	extensionHydrator?: GraphProjectionExtensionHydrator,
): Promise<SyncEvent> {
	if (event.operation === "delete") return deleteEventFor(event);
	const core = await hydrateCoreProjectionEvent(db, event);
	if (core) {
		return stampDirectDrainUpsert(core, projectionEpoch);
	}
	if (
		(event.entityKind === "entity" ||
			event.entityKind === "entity_resolution") &&
		extensionHydrator
	) {
		const extended = await extensionHydrator(db, event);
		if (extended) {
			return stampDirectDrainUpsert(extended, projectionEpoch);
		}
	}
	// An upsert whose row no longer exists is the final delete state. Delete
	// tombstones for relation kinds are included on every trigger event.
	return deleteEventFor(event);
}

/**
 * Hydrate the endpoint facts an edge needs but the batch does not carry.
 *
 * The Neo4j driver MATCHes both endpoints before merging a relationship, then
 * reads the relationship back and throws when it wrote nothing. For an edge
 * whose endpoint Fact has not been projected yet that throw is permanent, not
 * transient: the endpoint's own upsert event can sit hundreds of thousands of
 * sequences later, and this drain applies events in sequence order, so the edge
 * is waiting on a node queued behind it. One organization deadlocked exactly
 * this way at sequence 350,799 and stopped projecting for 37 days while a
 * million events piled up behind the wall.
 *
 * D1 is canonical, so the endpoints are always readable here. Emitting them
 * ahead of the edge makes the merge satisfiable whatever order the outbox is
 * in, and each fact's own event later re-upserts the identical current row.
 */
export async function edgeEndpointFactEvents(
	db: DbClient,
	organizationId: string,
	events: readonly SyncEvent[],
	projectionEpoch: string,
	alreadyProjected: ReadonlySet<string> = new Set(),
): Promise<SyncEvent[]> {
	const carried = new Set<string>(alreadyProjected);
	for (const event of events) {
		if (event.op === "upsert_fact" && typeof event.id === "string") {
			carried.add(event.id);
		}
	}
	const wanted = new Set<string>();
	for (const event of events) {
		if (event.op !== "upsert_edge") continue;
		for (const field of ["sourceFactId", "targetFactId"] as const) {
			const id = stringField(event.payload, field);
			if (id && !carried.has(id)) wanted.add(id);
		}
	}
	const rows = new Map(
		(
			await listProjectionFactsByIds(db, {
				organizationId,
				entityIds: [...wanted],
			})
		).map((row) => [row.id, row]),
	);
	const hydrated: SyncEvent[] = [];
	for (const entityId of wanted) {
		const row = rows.get(entityId);
		// A fact deleted from D1 cannot be projected. Leave the edge to fail its
		// own verification rather than inventing a node the canonical store does
		// not have.
		if (!row) continue;
		hydrated.push(
			stampDirectDrainUpsert(
				{
					op: "upsert_fact",
					id: row.id,
					orgId: organizationId,
					timestamp: Date.now(),
					payload: graphFactFromCanonical(row),
				},
				projectionEpoch,
			),
		);
	}
	return hydrated;
}

/**
 * Hydrate one coalesced batch for the inline drain.
 *
 * Unlike the Workflow, this path reads canonical rows event by event, so it
 * can name the exact outbox event that failed. The engine records the failure
 * against that single event instead of the whole batch.
 */
export async function hydrateDirectDrainBatch(input: {
	db: DbClient;
	organizationId: string;
	events: GraphProjectionOutboxEvent[];
	projectionEpoch: string;
	extensionHydrator?: GraphProjectionExtensionHydrator;
}): Promise<SyncEvent[]> {
	const syncEvents: SyncEvent[] = [];
	const projectedFactIds = new Set<string>();
	for (const event of input.events) {
		try {
			const hydrated = await hydrateGraphProjectionEvent(
				input.db,
				event,
				input.projectionEpoch,
				input.extensionHydrator,
			);
			for (const endpoint of await edgeEndpointFactEvents(
				input.db,
				input.organizationId,
				[hydrated],
				input.projectionEpoch,
				projectedFactIds,
			)) {
				syncEvents.push(endpoint);
				if (typeof endpoint.id === "string") {
					projectedFactIds.add(endpoint.id);
				}
			}
			if (hydrated.op === "upsert_fact") projectedFactIds.add(hydrated.id);
			syncEvents.push(hydrated);
		} catch (error) {
			throw new GraphProjectionHydrationError(error, [event]);
		}
	}
	return syncEvents;
}
