import { type GraphWriter, requireDecisionGraphWriter } from "./graph-writer";
import type { GraphDecision, GraphFact } from "./projection-records";
import { processSyncEvent } from "./sync";
import {
	assertCanonicalEnvelope,
	assertCanonicalScope,
	decisionGraphEdgePayload,
	normalizedEdge,
	payloadRecord,
} from "./sync-event-payload";
import type { SyncEvent } from "./types";

type ProjectionBatchPhase =
	| "node_upsert"
	| "relationship_delete"
	| "relationship_upsert"
	| "node_delete";

function projectionBatchPhase(event: SyncEvent): ProjectionBatchPhase {
	switch (event.op) {
		case "upsert_fact":
		case "upsert_domain":
		case "upsert_tedi":
		case "upsert_decision":
		case "upsert_knowledge_entry":
		case "upsert_skill":
		case "upsert_capability":
		case "upsert_entity":
		case "upsert_project":
		case "upsert_work_item":
		case "upsert_work_item_source":
			return "node_upsert";
		case "delete_edge":
		case "delete_tedi_expertise":
		case "delete_capability_link":
		case "revoke_entity_resolution":
		case "delete_decision_graph_edge":
			return "relationship_delete";
		case "upsert_edge":
		case "upsert_tedi_expertise":
		case "upsert_capability_link":
		case "upsert_entity_resolution":
		case "upsert_decision_graph_edge":
			return "relationship_upsert";
		case "delete_fact":
		case "delete_domain":
		case "delete_tedi":
		case "delete_decision":
		case "delete_knowledge_entry":
		case "delete_skill":
		case "delete_capability":
		case "delete_entity":
		case "delete_project":
		case "delete_work_item":
		case "delete_work_item_source":
			return "node_delete";
		default:
			throw new Error(`Unknown sync operation: ${event.op satisfies never}`);
	}
}

/**
 * Projection-optimized batch processing. Node and relationship batches use
 * UNWIND when the driver supports it; all other event types retain the strict
 * per-event path. Any error rejects the batch so the durable cursor cannot
 * advance past an unverified Neo4j commit.
 */
export async function processProjectionBatch(
	events: SyncEvent[],
	writer: GraphWriter,
	options?: { deferDecisionPredecessors?: boolean },
): Promise<void> {
	for (const event of events) assertCanonicalEnvelope(event);
	const phases: Record<ProjectionBatchPhase, SyncEvent[]> = {
		node_upsert: [],
		relationship_delete: [],
		relationship_upsert: [],
		node_delete: [],
	};
	for (const event of events) {
		phases[projectionBatchPhase(event)].push(event);
	}
	const factEvents = phases.node_upsert.filter(
		(event) => event.op === "upsert_fact",
	);
	const decisionEvents = phases.node_upsert.filter(
		(event) => event.op === "upsert_decision",
	);
	const otherNodeUpserts = phases.node_upsert.filter(
		(event) => event.op !== "upsert_fact" && event.op !== "upsert_decision",
	);
	const edgeEvents = phases.relationship_upsert.filter(
		(event) => event.op === "upsert_edge",
	);
	const otherRelationshipUpserts = phases.relationship_upsert.filter(
		(event) => event.op !== "upsert_edge",
	);

	if (factEvents.length > 0 && writer.upsertFacts) {
		const facts = factEvents.map((event) => {
			const payload = payloadRecord(event, "upsert_fact");
			assertCanonicalScope(event, payload, "upsert_fact", { requireId: true });
			return payload as unknown as GraphFact;
		});
		await writer.upsertFacts(facts);
	} else {
		for (const event of factEvents) await processSyncEvent(event, writer);
	}

	if (decisionEvents.length > 0) {
		const decisions = decisionEvents.map((event) => {
			const payload = payloadRecord(event, "upsert_decision");
			assertCanonicalScope(event, payload, "upsert_decision", {
				requireId: true,
			});
			return payload as unknown as GraphDecision;
		});
		if (options?.deferDecisionPredecessors && writer.upsertDecisionContexts) {
			await writer.upsertDecisionContexts(decisions, {
				requireProjectionEpoch: true,
				requireRepairEpoch: true,
			});
		} else if (writer.upsertDecisions) {
			await writer.upsertDecisions(decisions);
		} else {
			for (const event of decisionEvents) await processSyncEvent(event, writer);
		}
	}

	for (const event of otherNodeUpserts) {
		await processSyncEvent(event, writer);
	}

	const decisionEdgeDeletes = phases.relationship_delete.filter(
		(event) => event.op === "delete_decision_graph_edge",
	);
	if (decisionEdgeDeletes.length > 0) {
		await requireDecisionGraphWriter(
			writer,
			"deleteDecisionGraphEdges",
		)(decisionEdgeDeletes.map(decisionGraphEdgePayload));
	}
	for (const event of phases.relationship_delete) {
		if (event.op === "delete_decision_graph_edge") continue;
		await processSyncEvent(event, writer);
	}

	if (edgeEvents.length > 0 && writer.upsertEdges) {
		const edges = edgeEvents.map(normalizedEdge);
		await writer.upsertEdges(edges);
	} else {
		for (const event of edgeEvents) await processSyncEvent(event, writer);
	}

	const decisionEdgeUpserts = otherRelationshipUpserts.filter(
		(event) => event.op === "upsert_decision_graph_edge",
	);
	if (decisionEdgeUpserts.length > 0) {
		await requireDecisionGraphWriter(
			writer,
			"upsertDecisionGraphEdges",
		)(decisionEdgeUpserts.map(decisionGraphEdgePayload));
	}
	for (const event of otherRelationshipUpserts) {
		if (event.op === "upsert_decision_graph_edge") continue;
		await processSyncEvent(event, writer);
	}

	for (const event of phases.node_delete) {
		await processSyncEvent(event, writer);
	}
}
