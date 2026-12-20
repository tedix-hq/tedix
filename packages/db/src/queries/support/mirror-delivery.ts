import { and, asc, eq, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { jsonParameter } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import {
	supportTickets as schemaSupportTickets,
	type SupportTicketRow,
} from "../../schema/support";
import { workEvents as schemaWorkEvents } from "../../schema/work-events";
import { workItems as schemaWorkItems } from "../../schema/work-items";
import { freshSpecRevision, supportWorkPurpose } from "./work-purpose";

/** Idempotent outbox delivery: only consented fields enter platform Work. */
export async function deliverSupportMirror(
	db: DbQueryClient,
	ticket: SupportTicketRow,
	p: { projectId: string; tediId: string; eventId: string; now: string },
) {
	const supportTickets = coreTable(db, schemaSupportTickets);
	const workItems = coreTable(db, schemaWorkItems);
	const workEvents = coreTable(db, schemaWorkEvents);
	const purpose = await supportWorkPurpose(
		db,
		ticket.platformOrgId,
		p.projectId,
		p.now,
	);
	await db.batch([
		db
			.insert(workItems)
			.values({
				id: ticket.mirrorWorkItemId,
				orgId: ticket.platformOrgId,
				projectId: p.projectId,
				title: ticket.report.title,
				description: JSON.stringify({
					supportId: ticket.id,
					report: ticket.report,
				}),
				workKind: "operations",
				disposition: "accepted",
				riskLevel: "low",
				admissionSpecRevision: freshSpecRevision(db),
				...purpose,
				accountableOwnerType: "tedi",
				accountableOwnerId: p.tediId,
				deadline: ticket.nextUpdateDue,
				acceptanceContract: {
					version: 1,
					doneLooksLike:
						"Triage this consented support ticket. Draft a cited answer or escalate with a clear next step. Human replies require the designated admin to publish.",
				},
				sourceIntentId: `support-mirror:${ticket.id}`,
				createdAt: ticket.createdAt,
				acceptedAt: ticket.createdAt,
			})
			.onConflictDoNothing(),
		db.insert(workEvents).select(
			db
				.select({
					id: sql<string>`${p.eventId}`.as("id"),
					orgId: sql<string>`${ticket.platformOrgId}`.as("org_id"),
					workItemId: sql<string>`${ticket.mirrorWorkItemId}`.as(
						"work_item_id",
					),
					attemptId: sql<null>`NULL`.as("attempt_id"),
					eventType: sql<string>`'work.accepted'`.as("event_type"),
					actorType: sql<"system">`'system'`.as("actor_type"),
					actorId: sql<string>`'support-intake'`.as("actor_id"),
					actorSessionId: sql<null>`NULL`.as("actor_session_id"),
					payload: sql`${jsonParameter(db, {})}`.as("payload"),
					occurredAt: sql<string>`${p.now}`.as("occurred_at"),
				})
				.from(supportTickets)
				.where(
					and(
						eq(supportTickets.orgId, ticket.orgId),
						eq(supportTickets.id, ticket.id),
						eq(supportTickets.mirrorDelivery, "pending"),
					),
				),
		),
		db
			.update(supportTickets)
			.set({ mirrorDelivery: "delivered" })
			.where(
				and(
					eq(supportTickets.orgId, ticket.orgId),
					eq(supportTickets.id, ticket.id),
				),
			),
	]);
}

export async function listPendingSupportMirrors(
	db: DbQueryClient,
	platformOrgId: string,
) {
	const supportTickets = coreTable(db, schemaSupportTickets);
	return db
		.select()
		.from(supportTickets)
		.where(
			and(
				eq(supportTickets.platformOrgId, platformOrgId),
				eq(supportTickets.mirrorDelivery, "pending"),
			),
		)
		.orderBy(asc(supportTickets.createdAt))
		.limit(50);
}
