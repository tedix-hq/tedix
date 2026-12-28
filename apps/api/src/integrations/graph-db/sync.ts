/**
 * Graph DB Projection Consumer — D1 → Graph Database
 *
 * Migration-owned D1 triggers atomically append canonical projection events.
 * The strict outbox drain hydrates those events and dispatches them here.
 */

import { CAPABILITY_LINK_KINDS } from "@tedix/db/schema/capabilities";
import { type GraphWriter, requireDecisionGraphWriter } from "./graph-writer";
import {
	assertCanonicalEnvelope,
	canonicalPayload,
	decisionGraphEdgePayload,
	deletedDecisionGraphEdge,
	normalizedEdge,
	tombstoneKind,
	tombstoneText,
} from "./sync-event-payload";
import type { SyncEvent } from "./types";

export async function processSyncEvent(
	event: SyncEvent,
	writer: GraphWriter,
): Promise<void> {
	assertCanonicalEnvelope(event);
	const { op } = event;

	switch (event.op) {
		case "upsert_fact": {
			const p = canonicalPayload(event, { requireId: true });
			if (!p.id || !p.content)
				throw new Error("Invalid fact payload: missing id or content");
			await writer.upsertFact(p);
			break;
		}

		case "upsert_edge": {
			await writer.upsertEdge(normalizedEdge(event));
			break;
		}

		case "upsert_domain": {
			const p = canonicalPayload(event, { requireId: true });
			if (!p.id || !p.name)
				throw new Error("Invalid domain payload: missing id or name");
			await writer.upsertDomain(p);
			break;
		}

		case "upsert_tedi": {
			const p = canonicalPayload(event, { requireId: true });
			if (!p.id || !p.slug)
				throw new Error("Invalid tedi payload: missing id or slug");
			await writer.upsertTedi(p);
			break;
		}

		case "upsert_decision": {
			const p = canonicalPayload(event, { requireId: true });
			if (!p.id || !p.action || !p.rationale)
				throw new Error(
					"Invalid decision payload: missing id, action, or rationale",
				);
			await writer.upsertDecision(p);
			break;
		}

		case "upsert_knowledge_entry": {
			const p = canonicalPayload(event, {
				requireId: true,
			});
			if (!p.id || !p.title || !p.content)
				throw new Error(
					"Invalid knowledge_entry payload: missing id, title, or content",
				);
			await writer.upsertKnowledgeEntry(p);
			break;
		}

		case "upsert_skill": {
			const p = canonicalPayload(event, { requireId: true });
			if (!p.id || !p.title || !p.content)
				throw new Error("Invalid skill payload: missing id, title, or content");
			await writer.upsertSkill(p);
			break;
		}

		case "upsert_tedi_expertise": {
			// The canonical envelope owns tenant scope for this composite-key
			// payload; the projection drain does not repeat orgId in it.
			const p = canonicalPayload(event, {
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
				p.tediId,
				p.domainId,
				p.level,
				p.avgConfidence,
				event.orgId,
				p.projectionRepairEpoch,
				p.projectionEpoch,
			);
			break;
		}

		case "upsert_capability": {
			const p = canonicalPayload(event, { requireId: true });
			if (!p.id || !p.name || !p.slug)
				throw new Error(
					"Invalid capability payload: missing id, name, or slug",
				);
			await writer.upsertCapability(p);
			break;
		}

		case "upsert_entity": {
			const p = canonicalPayload(event, { requireId: true });
			if (!p.id || !p.orgId || !p.entityType || !p.normalizedName)
				throw new Error(
					"Invalid entity payload: missing id, orgId, entityType, or normalizedName",
				);
			await writer.upsertEntity(p);
			break;
		}

		case "upsert_project": {
			const p = canonicalPayload(event, { requireId: true });
			if (!p.id || !p.key || !p.name)
				throw new Error("Invalid project payload: missing id, key, or name");
			await writer.upsertProject(p);
			break;
		}

		case "upsert_work_item": {
			const p = canonicalPayload(event, { requireId: true });
			if (!p.id || !p.title || !p.disposition)
				throw new Error(
					"Invalid work_item payload: missing id, title, or disposition",
				);
			await writer.upsertWorkItem(p);
			break;
		}

		case "upsert_work_item_source": {
			const p = canonicalPayload(event, {
				requireId: true,
			});
			if (!p.id || !p.provider || !p.externalId)
				throw new Error(
					"Invalid work_item_source payload: missing id, provider, or externalId",
				);
			await writer.upsertWorkItemSource(p);
			break;
		}

		case "upsert_entity_resolution": {
			const p = canonicalPayload(event, {
				requireId: true,
			});
			if (!p.id || !p.orgId || !p.mentionId || !p.entityId)
				throw new Error(
					"Invalid entity resolution payload: missing id, orgId, mentionId, or entityId",
				);
			await writer.upsertEntityResolution(p);
			break;
		}

		case "upsert_capability_link": {
			const p = canonicalPayload(event, { allowMissingOrgId: true });
			if (!p.capabilityId || !p.entityKind || !p.entityId)
				throw new Error(
					"Invalid capability_link payload: missing capabilityId, entityKind, or entityId",
				);
			await writer.upsertCapabilityLink({ ...p, orgId: event.orgId });
			break;
		}

		case "delete_capability_link": {
			const p = canonicalPayload(event, { allowMissingOrgId: true });
			await writer.deleteCapabilityLink({
				orgId: event.orgId,
				capabilityId: tombstoneText(event.op, p, "capabilityId"),
				entityKind: tombstoneKind(
					event.op,
					p,
					"entityKind",
					CAPABILITY_LINK_KINDS,
				),
				entityId: tombstoneText(event.op, p, "entityId"),
			});
			break;
		}

		case "delete_capability":
			await writer.deleteCapability(event.id, event.orgId);
			break;

		case "delete_fact":
			await writer.deleteFact(event.id, event.orgId);
			break;

		case "delete_edge": {
			const p = canonicalPayload(event, { allowMissingOrgId: true });
			await writer.deleteEdge(
				tombstoneText(event.op, p, "sourceFactId"),
				tombstoneText(event.op, p, "targetFactId"),
				tombstoneText(event.op, p, "relationType"),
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
			const p = canonicalPayload(event, { allowMissingOrgId: true });
			await writer.deleteTediExpertise(
				tombstoneText(event.op, p, "tediId"),
				tombstoneText(event.op, p, "domainId"),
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
			)([deletedDecisionGraphEdge(event)]);
			break;

		case "revoke_entity_resolution": {
			const p = canonicalPayload(event, { allowMissingOrgId: true });
			await writer.revokeEntityResolution(
				event.id,
				event.orgId,
				tombstoneText(event.op, p, "validTo"),
			);
			break;
		}

		default:
			event satisfies never;
			throw new Error(`Unknown sync operation: ${op}`);
	}
}
