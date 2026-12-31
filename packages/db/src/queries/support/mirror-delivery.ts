import { permanentSupportReport } from "@tedix/api-contract/utils/support-report";
import { and, asc, eq, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import {
	supportTickets,
	type SupportTicketRow,
} from "../../schema-pg/tables/platform";
import { workEvents, workItems } from "../../schema-pg/tables/work";
import { freshSpecRevision, supportWorkPurpose } from "./work-purpose";

/** Idempotent outbox delivery: only consented fields enter platform Work. */
export async function deliverSupportMirror(
	db: DbQueryClient,
	ticket: SupportTicketRow,
	p: { projectId: string; tediId: string; eventId: string; now: string },
) {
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
					report: permanentSupportReport(ticket.report),
				}),
				workKind: "operations",
				disposition: "accepted",
				riskLevel: "low",
				admissionSpecRevision: freshSpecRevision,
				...purpose,
				accountableOwnerType: "tedi",
				accountableOwnerId: p.tediId,
				deadline: ticket.nextUpdateDue,
				acceptanceContract: {
					version: 1,
					doneLooksLike:
						"Triage this consented support ticket. Draft a cited answer and next step in the language specified by report.language, or escalate with a clear next step. Human replies require the designated admin to publish.",
				},
				sourceIntentId: `support-mirror:${ticket.id}`,
				createdAt: ticket.createdAt,
				acceptedAt: ticket.createdAt,
			})
			.onConflictDoNothing(),
		db.run(sql`
			INSERT INTO ${workEvents} (id, org_id, work_item_id, event_type, actor_type, actor_id, occurred_at)
			SELECT ${p.eventId}, ${ticket.platformOrgId}, ${ticket.mirrorWorkItemId},
				'work.accepted', 'system', 'support-intake', ${p.now}
			FROM ${supportTickets}
			WHERE ${supportTickets.orgId} = ${ticket.orgId}
				AND ${supportTickets.id} = ${ticket.id}
				AND ${supportTickets.mirrorDelivery} = 'pending'
		`),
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
