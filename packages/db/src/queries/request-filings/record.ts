import { and, eq, exists, isNull, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import type { AgentSessionRequestRow } from "../../schema/agent-session-requests";
import type { AgentSessionRequestOwner } from "../agent-session-requests";
import { FILING_SURFACE } from "./filing-sql";
import { jsonParameter, jsonRead } from "../../core-store/pg-sql";
import { learningInteractionEvents } from "../../schema-pg/tables/evaluations";
import { agentSessionRequests } from "../../schema-pg/tables/external-agents";
import { projects, workEvents, workItems } from "../../schema-pg/tables/work";

/** Audit and compare-and-swap move commit together; a stale classifier cannot undo a correction. */
export async function recordRequestFiling(
	db: DbQueryClient,
	input: AgentSessionRequestOwner & {
		row: AgentSessionRequestRow;
		projectId: string | null;
		by: "auto" | "correction";
		confidence: number | null;
		suggestedProjectId?: string;
		pending?: boolean;
		reason: string;
		now: string;
		actionable?: boolean;
		factoryProposal?: boolean;
		workItemId?: string | null;
		learningOwnerId?: string;
		shareCorrection?: boolean;
	},
) {
	const eventId = crypto.randomUUID();
	const shared =
		input.by === "correction" &&
		input.shareCorrection &&
		input.projectId !== null;
	const filingAt = new Date(
		Math.max(Date.parse(input.now), Date.parse(input.row.updatedAt) + 1),
	).toISOString();
	const match = and(
		eq(agentSessionRequests.organizationId, input.organizationId),
		eq(agentSessionRequests.userId, input.userId),
		eq(agentSessionRequests.id, input.row.id),
		eq(agentSessionRequests.updatedAt, input.row.updatedAt),
		input.row.projectId
			? eq(agentSessionRequests.projectId, input.row.projectId)
			: isNull(agentSessionRequests.projectId),
		input.projectId
			? exists(
					db
						.select({ id: projects.id })
						.from(projects)
						.where(
							and(
								eq(projects.orgId, input.organizationId),
								eq(projects.id, input.projectId),
							),
						),
				)
			: undefined,
	);
	const metadata = {
		ledgerOwnerId: input.userId,
		previousProjectId: input.row.projectId,
		projectId: input.projectId,
		text: input.row.text,
		by: input.by,
		confidence: input.confidence,
		suggestedProjectId: input.suggestedProjectId ?? null,
		pending: input.pending ?? false,
		reason: input.reason,
		actionable: input.actionable ?? false,
		factoryProposal: input.factoryProposal ?? false,
		workItemId: input.workItemId ?? null,
	};
	// The filing event inserted first in this batch commits the move, so
	// check for the event row this batch inserted.
	const filedHere = exists(
		db
			.select({ id: learningInteractionEvents.id })
			.from(learningInteractionEvents)
			.where(
				and(
					eq(learningInteractionEvents.organizationId, input.organizationId),
					eq(learningInteractionEvents.id, eventId),
				),
			),
	);
	const moveProposal = [
		db
			.update(workItems)
			.set({
				projectId: input.projectId,
				objectiveId: input.projectId
					? sql<
							string | null
						>`(select p.objective_id from projects p where p.org_id = ${input.organizationId} and p.id = ${input.projectId})`
					: null,
				updatedAt: filingAt,
				version: sql`${workItems.version} + 1`,
				admissionSpecRevision: sql`replace(gen_random_uuid()::text, '-', '')`,
			})
			.where(
				and(
					eq(workItems.orgId, input.organizationId),
					eq(workItems.sourceIntentId, `request-filing:${input.row.id}`),
					eq(workItems.disposition, "proposed"),
					sql`${jsonRead(workItems.provenance, ["source"])} = 'request-ledger'`,
					filedHere,
				),
			),
		db.insert(workEvents).select(
			db
				.select({
					id: sql<string>`${crypto.randomUUID()}`.as("id"),
					orgId: workItems.orgId,
					workItemId: workItems.id,
					eventType: sql<string>`'work.specification_updated'`.as("event_type"),
					actorType: sql<"user">`'user'`.as("actor_type"),
					actorId: sql<string>`${input.userId}`.as("actor_id"),
					payload: sql<
						Record<string, string | null>
					>`${jsonParameter({ requestId: input.row.id, previousProjectId: input.row.projectId, projectId: input.projectId, by: input.by })}`.as(
						"payload",
					),
					occurredAt: sql<string>`${filingAt}`.as("occurred_at"),
				})
				.from(workItems)
				.where(
					and(
						eq(workItems.orgId, input.organizationId),
						eq(workItems.sourceIntentId, `request-filing:${input.row.id}`),
						// The proposal update above changed this row.
						sql`${workItems}.xmin = pg_current_xact_id()::xid`,
					),
				),
		),
	];
	const [events, rows] = await db.batch([
		db
			.insert(learningInteractionEvents)
			.select(
				db
					.select({
						id: sql<string>`${eventId}`.as("id"),
						organizationId: agentSessionRequests.organizationId,
						actorType: sql<"service">`'service'`.as("actor_type"),
						actorId:
							sql<string>`${input.by === "auto" ? "request-auto-filer" : input.userId}`.as(
								"actor_id",
							),
						clientEventId: sql<string>`${eventId}`.as("client_event_id"),
						signalClass: sql<"quality">`'quality'`.as("signal_class"),
						eventKind: sql<
							"accepted" | "edited" | "delivered"
						>`${input.by === "auto" ? (input.pending ? "delivered" : "accepted") : "edited"}`.as(
							"event_kind",
						),
						scopeKind: sql<
							"personal" | "project"
						>`${shared ? "project" : "personal"}`.as("scope_kind"),
						scopeId:
							sql<string>`${shared ? input.projectId! : (input.learningOwnerId ?? input.userId)}`.as(
								"scope_id",
							),
						issueKey: sql<string>`${`request-filing:${input.row.id}`}`.as(
							"issue_key",
						),
						surface: sql<string>`${FILING_SURFACE}`.as("surface"),
						targetType: sql<string>`'request'`.as("target_type"),
						targetId: agentSessionRequests.id,
						metadata: sql<typeof metadata>`${jsonParameter(metadata)}`.as(
							"metadata",
						),
						occurredAt: sql<string>`${filingAt}`.as("occurred_at"),
						createdAt: sql<string>`${filingAt}`.as("created_at"),
					})
					.from(agentSessionRequests)
					.where(match),
			)
			.returning(),
		db
			.update(agentSessionRequests)
			.set({
				projectId: input.projectId,
				updatedAt: filingAt,
				filingRetryAt: null,
			})
			.where(and(match, filedHere))
			.returning(),
		...moveProposal,
	]);
	return rows[0] ? { row: rows[0], event: events[0]! } : null;
}
