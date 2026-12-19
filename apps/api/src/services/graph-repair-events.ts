import type { DbClient } from "@tedix/db/client";
import {
	listProjectionDecisions,
	listProjectionEntities,
	listProjectionEntityResolutions,
	listProjectionKnowledgeEntries,
	listProjectionTedis,
} from "@tedix/db/queries/graph-projection-read-model/entities";
import {
	listProjectionCapabilities,
	listProjectionCapabilityLinks,
	listProjectionExpertise,
	listProjectionSkills,
} from "@tedix/db/queries/graph-projection-read-model/skills";
import {
	listProjectionProjects,
	listProjectionWorkItems,
	listProjectionWorkItemSources,
} from "@tedix/db/queries/graph-projection-read-model/work";
import type {
	GraphProjectionEntityKind,
	GraphProjectionRepairPhase,
} from "@tedix/db/schema/graph-projection";
import type { SyncEvent } from "../integrations/graph-db/types";
import { syncEvent } from "./graph-canonical-mapping";
import type { syntheticRepairEvent } from "./graph-projection-repair";

export const GRAPH_PROJECTION_POST_REPAIR_DRAIN_EVENT_BUDGET = 31;
// Two equally expensive worst cases at nine statements each. A clean batch:
// two lease-acquire statements, readiness/cursor/batch reads, the pre-write
// renewal, the checkpoint's renewal and cursor advance, and release. A
// last-event writer failure: the same reads and pre-write renewal, then two
// failure updates and release instead of the checkpoint.
export const GRAPH_PROJECTION_POST_REPAIR_DRAIN_FIXED_D1_QUERY_UPPER_BOUND = 9;
export const GRAPH_PROJECTION_POST_REPAIR_DRAIN_FIXED_D1_QUERY_HEADROOM = 9;
export const GRAPH_PROJECTION_POST_REPAIR_DRAIN_D1_QUERY_CEILING =
	GRAPH_PROJECTION_POST_REPAIR_DRAIN_EVENT_BUDGET +
	GRAPH_PROJECTION_POST_REPAIR_DRAIN_FIXED_D1_QUERY_HEADROOM;

const GRAPH_PROJECTION_REPAIR_PHASE_ORDER = [
	"domains",
	"facts",
	"edges",
	"tedis",
	"decisions",
	"decision_predecessors",
	"knowledge_entries",
	"skills",
	"tedi_expertise",
	"capabilities",
	"capability_links",
	"entities",
	"entity_resolutions",
	"projects",
	"work_items",
	"work_item_sources",
	"sweep",
	"complete",
] as const satisfies readonly GraphProjectionRepairPhase[];

export type GraphProjectionPostRepairDrainPlan = {
	maxBatches: 0 | 1;
	batchSize: number;
	d1QueryCeiling: number;
};

/**
 * A graph.sync invocation may finish a baseline page loop and still have
 * ordered outbox work after the captured high-water mark. Keep that inline
 * drain deliberately small: one call, at most 32 hydrated events. Remaining
 * backlog stays durable for the projection Workflow or the next sync request.
 */
export function planPostRepairGraphProjectionDrain(input: {
	repairComplete: boolean;
	requestedBatches: number;
	requestedBatchSize: number;
}): GraphProjectionPostRepairDrainPlan {
	const enabled = input.repairComplete && input.requestedBatches > 0;
	return {
		maxBatches: enabled ? 1 : 0,
		batchSize: enabled
			? Math.max(
					1,
					Math.min(
						GRAPH_PROJECTION_POST_REPAIR_DRAIN_EVENT_BUDGET,
						Math.trunc(input.requestedBatchSize),
					),
				)
			: 0,
		d1QueryCeiling: enabled
			? GRAPH_PROJECTION_POST_REPAIR_DRAIN_D1_QUERY_CEILING
			: 0,
	};
}

type RepairEventPage = {
	events: SyncEvent[];
	nextCursor: string | null;
	done: boolean;
};

export function nextRepairPhase(
	phase: GraphProjectionRepairPhase,
): GraphProjectionRepairPhase {
	const index = GRAPH_PROJECTION_REPAIR_PHASE_ORDER.indexOf(phase);
	return GRAPH_PROJECTION_REPAIR_PHASE_ORDER[index + 1] ?? "complete";
}

function eventPage<T extends { id: string }>(
	rows: T[],
	limit: number,
	toEvent: (row: T) => SyncEvent,
): RepairEventPage {
	const done = rows.length <= limit;
	const page = rows.slice(0, limit);
	return {
		events: page.map(toEvent),
		nextCursor: done ? null : (page.at(-1)?.id ?? null),
		done,
	};
}

export async function readManagedRepairEventPage(
	input: {
		db: DbClient;
		organizationId: string;
		repairEpoch: string;
		phase: Exclude<
			GraphProjectionRepairPhase,
			"domains" | "facts" | "edges" | "sweep" | "complete"
		>;
		afterId: string | null;
		limit: number;
	},
	createRepairEvent: typeof syntheticRepairEvent,
): Promise<RepairEventPage> {
	const pageLimit = input.limit + 1;
	const repairEvent = (
		entityKind: GraphProjectionEntityKind,
		entityId: string,
	) =>
		createRepairEvent({
			organizationId: input.organizationId,
			entityKind,
			entityId,
			repairEpoch: input.repairEpoch,
		});
	switch (input.phase) {
		case "tedis":
			return eventPage(
				await listProjectionTedis(input.db, {
					organizationId: input.organizationId,
					afterId: input.afterId,
					limit: pageLimit,
				}),
				input.limit,
				(row) =>
					syncEvent(repairEvent("tedi", row.id), "upsert_tedi", {
						id: row.id,
						orgId: row.organizationId,
						slug: row.slug,
						name: row.name,
					}),
			);
		case "decisions":
		case "decision_predecessors":
			return eventPage(
				await listProjectionDecisions(input.db, {
					organizationId: input.organizationId,
					afterId: input.afterId,
					limit: pageLimit,
				}),
				input.limit,
				(row) =>
					syncEvent(repairEvent("decision", row.id), "upsert_decision", {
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
					}),
			);
		case "knowledge_entries":
			return eventPage(
				await listProjectionKnowledgeEntries(input.db, {
					organizationId: input.organizationId,
					afterId: input.afterId,
					limit: pageLimit,
				}),
				input.limit,
				(row) => {
					const event = repairEvent("knowledge_entry", row.id);
					return syncEvent(event, "upsert_knowledge_entry", {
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
					});
				},
			);
		case "skills":
			return eventPage(
				await listProjectionSkills(input.db, {
					organizationId: input.organizationId,
					afterId: input.afterId,
					limit: pageLimit,
				}),
				input.limit,
				(row) => {
					const event = repairEvent("skill", row.id);
					return syncEvent(event, "upsert_skill", {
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
					});
				},
			);
		case "projects":
			return eventPage(
				await listProjectionProjects(input.db, {
					organizationId: input.organizationId,
					afterId: input.afterId,
					limit: pageLimit,
				}),
				input.limit,
				(row) => {
					const event = repairEvent("project", row.id);
					return syncEvent(event, "upsert_project", {
						id: row.id,
						orgId: row.organizationId,
						key: row.key,
						name: row.name,
						status: row.status,
						leadTediId: row.leadTediId ?? null,
						objectiveId: row.objectiveId ?? null,
						createdAt: row.createdAt ?? event.createdAt,
						updatedAt: row.updatedAt ?? row.createdAt ?? event.createdAt,
					});
				},
			);
		case "work_items":
			return eventPage(
				await listProjectionWorkItems(input.db, {
					organizationId: input.organizationId,
					afterId: input.afterId,
					limit: pageLimit,
				}),
				input.limit,
				(row) => {
					const event = repairEvent("work_item", row.id);
					return syncEvent(event, "upsert_work_item", {
						id: row.id,
						orgId: row.organizationId,
						title: row.title,
						workKind: row.workKind,
						disposition: row.disposition,
						priority: row.priority,
						projectId: row.projectId ?? null,
						parentWorkItemId: row.parentWorkItemId ?? null,
						assigneeTediId: row.assigneeTediId ?? null,
						objectiveId: row.objectiveId ?? null,
						createdAt: row.createdAt ?? event.createdAt,
						updatedAt: row.updatedAt ?? row.createdAt ?? event.createdAt,
					});
				},
			);
		case "work_item_sources":
			return eventPage(
				await listProjectionWorkItemSources(input.db, {
					organizationId: input.organizationId,
					afterId: input.afterId,
					limit: pageLimit,
				}),
				input.limit,
				(row) => {
					const event = repairEvent("work_item_source", row.id);
					return syncEvent(event, "upsert_work_item_source", {
						id: row.id,
						orgId: row.organizationId,
						provider: row.provider,
						externalId: row.externalId,
						kind: row.kind,
						state: row.state,
						title: row.title ?? null,
						externalUrl: row.externalUrl ?? null,
						projectId: row.projectId ?? null,
						workItemId: row.workItemId ?? null,
						createdAt: row.createdAt ?? event.createdAt,
						updatedAt: row.updatedAt ?? row.createdAt ?? event.createdAt,
					});
				},
			);
		case "tedi_expertise":
			return eventPage(
				await listProjectionExpertise(input.db, {
					organizationId: input.organizationId,
					afterId: input.afterId,
					limit: pageLimit,
				}),
				input.limit,
				(row) =>
					syncEvent(
						repairEvent("tedi_expertise", row.id),
						"upsert_tedi_expertise",
						{
							orgId: input.organizationId,
							tediId: row.tediId,
							domainId: row.domainId,
							level: row.level,
							avgConfidence: row.avgConfidence,
						},
					),
			);
		case "capabilities":
			return eventPage(
				await listProjectionCapabilities(input.db, {
					organizationId: input.organizationId,
					afterId: input.afterId,
					limit: pageLimit,
				}),
				input.limit,
				(row) =>
					syncEvent(repairEvent("capability", row.id), "upsert_capability", {
						id: row.id,
						orgId: row.organizationId,
						parentId: row.parentId ?? null,
						name: row.name,
						slug: row.slug,
						valueStream: row.valueStream ?? null,
						paceLayer: row.paceLayer,
						maturityScore: row.maturityScore ?? null,
						status: row.status,
					}),
			);
		case "capability_links":
			return eventPage(
				await listProjectionCapabilityLinks(input.db, {
					organizationId: input.organizationId,
					afterId: input.afterId,
					limit: pageLimit,
				}),
				input.limit,
				(row) =>
					syncEvent(
						repairEvent("capability_link", row.id),
						"upsert_capability_link",
						{
							orgId: row.organizationId,
							capabilityId: row.capabilityId,
							entityKind: row.entityKind,
							entityId: row.entityId,
						},
					),
			);
		case "entities":
			return eventPage(
				await listProjectionEntities(input.db, {
					organizationId: input.organizationId,
					afterId: input.afterId,
					limit: pageLimit,
				}),
				input.limit,
				(row) =>
					syncEvent(repairEvent("entity", row.id), "upsert_entity", {
						id: row.id,
						orgId: row.organizationId,
						entityType: row.entityType,
						displayName: row.displayName,
						normalizedName: row.normalizedName,
						status: row.status,
						mergedIntoEntityId: row.mergedIntoEntityId ?? null,
						version: row.version,
						updatedAt: row.updatedAt,
					}),
			);
		case "entity_resolutions":
			return eventPage(
				await listProjectionEntityResolutions(input.db, {
					organizationId: input.organizationId,
					afterId: input.afterId,
					limit: pageLimit,
				}),
				input.limit,
				(row) =>
					syncEvent(
						repairEvent("entity_resolution", row.id),
						"upsert_entity_resolution",
						{
							id: row.id,
							orgId: row.organizationId,
							mentionId: row.mentionId,
							factId: row.sourceFactId,
							entityId: row.entityId!,
							decisionId: row.decisionId,
							confidence: row.confidence,
							validFrom: row.validFrom,
							validTo: row.validTo,
							status: row.status,
						},
					),
			);
	}
}
