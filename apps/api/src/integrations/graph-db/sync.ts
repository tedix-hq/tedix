/**
 * Graph DB Projection Consumer — D1 → Graph Database
 *
 * Migration-owned D1 triggers atomically append canonical projection events.
 * The strict outbox drain hydrates those events and dispatches them here.
 */

import { type GraphWriter, requireDecisionGraphWriter } from "./graph-writer";
import type {
	GraphDecision,
	GraphDomain,
	GraphFact,
	GraphKnowledgeEntry,
	GraphTedi,
	GraphTediExpertise,
} from "./projection-records";
import {
	assertCanonicalEnvelope,
	assertCanonicalScope,
	decisionGraphEdgePayload,
	normalizedEdge,
	payloadRecord,
} from "./sync-event-payload";
import type {
	GraphCapability,
	GraphCapabilityLink,
	GraphEntity,
	GraphEntityResolution,
	GraphEntityResolutionRevocation,
	GraphProject,
	GraphSkill,
	GraphSyncEdge,
	GraphWorkItem,
	GraphWorkItemSource,
	SyncEvent,
} from "./types";

export async function processSyncEvent(
	event: SyncEvent,
	writer: GraphWriter,
): Promise<void> {
	assertCanonicalEnvelope(event);
	const { op, payload } = event;

	switch (op) {
		case "upsert_fact": {
			const p = payloadRecord(event, "upsert_fact");
			assertCanonicalScope(event, p, "upsert_fact", { requireId: true });
			if (!p.id || !p.content)
				throw new Error("Invalid fact payload: missing id or content");
			await writer.upsertFact(p as unknown as GraphFact);
			break;
		}

		case "upsert_edge": {
			await writer.upsertEdge(normalizedEdge(event));
			break;
		}

		case "upsert_domain": {
			const p = payloadRecord(event, "upsert_domain");
			assertCanonicalScope(event, p, "upsert_domain", { requireId: true });
			if (!p.id || !p.name)
				throw new Error("Invalid domain payload: missing id or name");
			await writer.upsertDomain(p as unknown as GraphDomain);
			break;
		}

		case "upsert_tedi": {
			const p = payloadRecord(event, "upsert_tedi");
			assertCanonicalScope(event, p, "upsert_tedi", { requireId: true });
			if (!p.id || !p.slug)
				throw new Error("Invalid tedi payload: missing id or slug");
			await writer.upsertTedi(p as unknown as GraphTedi);
			break;
		}

		case "upsert_decision": {
			const p = payloadRecord(event, "upsert_decision");
			assertCanonicalScope(event, p, "upsert_decision", { requireId: true });
			if (!p.id || !p.action || !p.rationale)
				throw new Error(
					"Invalid decision payload: missing id, action, or rationale",
				);
			await writer.upsertDecision(p as unknown as GraphDecision);
			break;
		}

		case "upsert_knowledge_entry": {
			const p = payloadRecord(event, "upsert_knowledge_entry");
			assertCanonicalScope(event, p, "upsert_knowledge_entry", {
				requireId: true,
			});
			if (!p.id || !p.title || !p.content)
				throw new Error(
					"Invalid knowledge_entry payload: missing id, title, or content",
				);
			await writer.upsertKnowledgeEntry(p as unknown as GraphKnowledgeEntry);
			break;
		}

		case "upsert_skill": {
			const p = payloadRecord(event, "upsert_skill");
			assertCanonicalScope(event, p, "upsert_skill", { requireId: true });
			if (!p.id || !p.title || !p.content)
				throw new Error("Invalid skill payload: missing id, title, or content");
			await writer.upsertSkill(p as unknown as GraphSkill);
			break;
		}

		case "upsert_tedi_expertise": {
			const p = payloadRecord(event, "upsert_tedi_expertise");
			// The canonical envelope owns tenant scope for this composite-key
			// payload; the projection drain does not repeat orgId in it.
			assertCanonicalScope(event, p, "upsert_tedi_expertise", {
				allowMissingOrgId: true,
			});
			if (
				!p.tediId ||
				!p.domainId ||
				!p.level ||
				typeof p.avgConfidence !== "number"
			)
				throw new Error(
					"Invalid tedi_expertise payload: missing tediId, domainId, level, or avgConfidence",
				);
			await writer.upsertTediExpertise(
				p.tediId as string,
				p.domainId as string,
				p.level as string,
				p.avgConfidence,
				event.orgId,
				typeof p.projectionRepairEpoch === "string"
					? p.projectionRepairEpoch
					: undefined,
				typeof p.projectionEpoch === "string" ? p.projectionEpoch : undefined,
			);
			break;
		}

		case "upsert_capability": {
			const p = payloadRecord(event, "upsert_capability");
			assertCanonicalScope(event, p, "upsert_capability", { requireId: true });
			if (!p.id || !p.name || !p.slug)
				throw new Error(
					"Invalid capability payload: missing id, name, or slug",
				);
			await writer.upsertCapability(p as unknown as GraphCapability);
			break;
		}

		case "upsert_entity": {
			const p = payloadRecord(event, "upsert_entity");
			assertCanonicalScope(event, p, "upsert_entity", { requireId: true });
			if (!p.id || !p.orgId || !p.entityType || !p.normalizedName)
				throw new Error(
					"Invalid entity payload: missing id, orgId, entityType, or normalizedName",
				);
			await writer.upsertEntity(p as unknown as GraphEntity);
			break;
		}

		case "upsert_project": {
			const p = payloadRecord(event, "upsert_project");
			assertCanonicalScope(event, p, "upsert_project", { requireId: true });
			if (!p.id || !p.key || !p.name)
				throw new Error("Invalid project payload: missing id, key, or name");
			await writer.upsertProject(p as unknown as GraphProject);
			break;
		}

		case "upsert_work_item": {
			const p = payloadRecord(event, "upsert_work_item");
			assertCanonicalScope(event, p, "upsert_work_item", { requireId: true });
			if (!p.id || !p.title || !p.disposition)
				throw new Error(
					"Invalid work_item payload: missing id, title, or disposition",
				);
			await writer.upsertWorkItem(p as unknown as GraphWorkItem);
			break;
		}

		case "upsert_work_item_source": {
			const p = payloadRecord(event, "upsert_work_item_source");
			assertCanonicalScope(event, p, "upsert_work_item_source", {
				requireId: true,
			});
			if (!p.id || !p.provider || !p.externalId)
				throw new Error(
					"Invalid work_item_source payload: missing id, provider, or externalId",
				);
			await writer.upsertWorkItemSource(p as unknown as GraphWorkItemSource);
			break;
		}

		case "upsert_entity_resolution": {
			const p = payloadRecord(event, "upsert_entity_resolution");
			assertCanonicalScope(event, p, "upsert_entity_resolution", {
				requireId: true,
			});
			if (!p.id || !p.orgId || !p.mentionId || !p.entityId)
				throw new Error(
					"Invalid entity resolution payload: missing id, orgId, mentionId, or entityId",
				);
			await writer.upsertEntityResolution(
				p as unknown as GraphEntityResolution,
			);
			break;
		}

		case "upsert_capability_link":
		case "delete_capability_link": {
			const p = payloadRecord(event, op);
			assertCanonicalScope(event, p, op, { allowMissingOrgId: true });
			if (!p.capabilityId || !p.entityKind || !p.entityId)
				throw new Error(
					"Invalid capability_link payload: missing capabilityId, entityKind, or entityId",
				);
			const link = {
				...p,
				orgId: event.orgId,
			} as unknown as GraphCapabilityLink;
			if (op === "upsert_capability_link")
				await writer.upsertCapabilityLink(link);
			else await writer.deleteCapabilityLink(link);
			break;
		}

		case "delete_capability":
			await writer.deleteCapability(event.id, event.orgId);
			break;

		case "delete_fact":
			await writer.deleteFact(event.id, event.orgId);
			break;

		case "delete_edge": {
			if (!payload) throw new Error("delete_edge requires tombstone payload");
			const edgePayload = payload as unknown as Record<string, unknown>;
			assertCanonicalScope(event, edgePayload, "delete_edge", {
				allowMissingOrgId: true,
			});
			const edge = edgePayload as unknown as GraphSyncEdge;
			if (!edge.sourceFactId || !edge.targetFactId || !edge.relationType)
				throw new Error("Invalid edge tombstone payload");
			await writer.deleteEdge(
				edge.sourceFactId,
				edge.targetFactId,
				edge.relationType,
				event.orgId,
			);
			break;
		}

		case "delete_domain":
			await writer.deleteDomain(event.id, event.orgId);
			break;

		case "delete_tedi":
			await writer.deleteTedi(event.id, event.orgId);
			break;

		case "delete_decision":
			await writer.deleteDecision(event.id, event.orgId);
			break;

		case "delete_knowledge_entry":
			await writer.deleteKnowledgeEntry(event.id, event.orgId);
			break;

		case "delete_skill":
			await writer.deleteSkill(event.id, event.orgId);
			break;

		case "delete_tedi_expertise": {
			if (!payload)
				throw new Error("delete_tedi_expertise requires tombstone payload");
			const expertisePayload = payload as unknown as Record<string, unknown>;
			assertCanonicalScope(event, expertisePayload, "delete_tedi_expertise", {
				allowMissingOrgId: true,
			});
			const expertise = expertisePayload as unknown as GraphTediExpertise;
			await writer.deleteTediExpertise(
				expertise.tediId,
				expertise.domainId,
				event.orgId,
			);
			break;
		}

		case "delete_project":
			await writer.deleteProject(event.id, event.orgId);
			break;

		case "delete_work_item":
			await writer.deleteWorkItem(event.id, event.orgId);
			break;

		case "delete_work_item_source":
			await writer.deleteWorkItemSource(event.id, event.orgId);
			break;

		case "delete_entity":
			await writer.deleteEntity(event.id, event.orgId);
			break;

		case "upsert_decision_graph_edge":
			await requireDecisionGraphWriter(
				writer,
				"upsertDecisionGraphEdges",
			)([decisionGraphEdgePayload(event)]);
			break;

		case "delete_decision_graph_edge":
			await requireDecisionGraphWriter(
				writer,
				"deleteDecisionGraphEdges",
			)([decisionGraphEdgePayload(event)]);
			break;

		case "revoke_entity_resolution": {
			if (!payload)
				throw new Error(
					"revoke_entity_resolution requires a canonical validity tombstone",
				);
			const revocation = payload as unknown as GraphEntityResolutionRevocation;
			if (
				typeof revocation.validTo !== "string" ||
				revocation.validTo.length === 0
			) {
				throw new Error(
					"Invalid entity resolution revocation payload: missing validTo",
				);
			}
			await writer.revokeEntityResolution(
				event.id,
				event.orgId,
				revocation.validTo,
			);
			break;
		}

		default:
			throw new Error(`Unknown sync operation: ${op satisfies never}`);
	}
}
