import { permanentSupportReport } from "@tedix/api-contract/utils/support-report";
import { and, asc, eq, exists, notInArray, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import {
	supportTickets,
	type SupportTicketRow,
} from "../../schema-pg/tables/platform";
import {
	projects,
	workEvents,
	workItems,
	workItemComments,
} from "../../schema-pg/tables/work";
import { resolveWorkItemSteward } from "../work-items/stewardship";
import {
	announceCommittedSupervisorChange,
	noteWorkItemChange,
} from "../../core-store/work-change";
import { SupportStateError } from "./errors";
import * as mirrorDelivery from "./mirror-delivery";
import { freshSpecRevision, supportWorkPurpose } from "./work-purpose";

// Keep the existing tickets entry point for callers of the mirror queries.
export function deliverSupportMirror(
	db: DbQueryClient,
	ticket: SupportTicketRow,
	p: Parameters<typeof mirrorDelivery.deliverSupportMirror>[2],
) {
	return mirrorDelivery.deliverSupportMirror(db, ticket, p);
}

export function listPendingSupportMirrors(
	db: DbQueryClient,
	platformOrgId: string,
) {
	return mirrorDelivery.listPendingSupportMirrors(db, platformOrgId);
}

export async function ensureSupportProject(
	db: DbQueryClient,
	p: {
		id: string;
		orgId: string;
		key: string;
		ownerTediId?: string;
		now: string;
	},
) {
	await db
		.insert(projects)
		.values({
			id: p.id,
			orgId: p.orgId,
			key: p.key,
			name: "Support",
			leadTediId: p.ownerTediId,
			createdAt: p.now,
		})
		.onConflictDoNothing();
	const row = (
		await db
			.select()
			.from(projects)
			.where(and(eq(projects.orgId, p.orgId), eq(projects.key, p.key)))
			.limit(1)
	)[0];
	if (!row || row.status !== "active")
		throw new SupportStateError(
			"Support project is unavailable; activate the Support project before filing",
		);
	return row;
}
export async function getSupportTicket(
	db: DbQueryClient,
	orgId: string,
	id: string,
	reporterKey?: string,
) {
	return (
		(
			await db
				.select()
				.from(supportTickets)
				.where(
					and(
						eq(supportTickets.orgId, orgId),
						eq(supportTickets.id, id),
						reporterKey
							? eq(supportTickets.reporterKey, reporterKey)
							: undefined,
					),
				)
				.limit(1)
		)[0] ?? null
	);
}
/** Ticket-scoped staff read. The caller must be the configured Support tedi/admin. */
export async function getStaffSupportTicket(
	db: DbQueryClient,
	platformOrgId: string,
	id: string,
) {
	return (
		(
			await db
				.select()
				.from(supportTickets)
				.where(
					and(
						eq(supportTickets.platformOrgId, platformOrgId),
						eq(supportTickets.id, id),
					),
				)
				.limit(1)
		)[0] ?? null
	);
}
export async function listSupportTickets(
	db: DbQueryClient,
	p: {
		orgId: string;
		reporterKey?: string;
		staff?: boolean;
		includeClosed?: boolean;
		limit: number;
	},
) {
	return db
		.select()
		.from(supportTickets)
		.where(
			and(
				p.staff
					? eq(supportTickets.platformOrgId, p.orgId)
					: eq(supportTickets.orgId, p.orgId),
				p.reporterKey
					? eq(supportTickets.reporterKey, p.reporterKey)
					: undefined,
				p.staff && !p.includeClosed
					? notInArray(supportTickets.status, [
							"resolved",
							"closed-without-confirmation",
						])
					: undefined,
			),
		)
		.orderBy(asc(supportTickets.nextUpdateDue))
		.limit(p.limit);
}
/**
 * The reporter's own Work Item follows the acceptance rule: with an accountable
 * owner it is accepted on filing; without one it stays proposed and waits in
 * triage. The ticket is recorded either way.
 */
/** The reporter's and the support team's open screens show this ticket. */
function announceSupportChange(ticket: {
	orgId: string;
	platformOrgId: string;
}) {
	for (const orgId of new Set([ticket.orgId, ticket.platformOrgId]))
		announceCommittedSupervisorChange(orgId);
}

export async function createSupportTicket(
	db: DbQueryClient,
	ticket: typeof supportTickets.$inferInsert,
	owner: { type: "user" | "tedi"; id: string } | null,
) {
	const stewardship = await resolveWorkItemSteward(db, {
		orgId: ticket.orgId,
		projectId: ticket.projectId,
		workKind: "operations",
		accountableOwnerType: owner?.type,
		accountableOwnerId: owner?.id,
	});
	const purpose = await supportWorkPurpose(
		db,
		ticket.orgId,
		ticket.projectId,
		ticket.createdAt,
	);
	await db.batch([
		db
			.insert(workItems)
			.values({
				id: ticket.workItemId,
				orgId: ticket.orgId,
				projectId: ticket.projectId,
				title: ticket.report.title,
				description: JSON.stringify(permanentSupportReport(ticket.report)),
				workKind: "operations",
				disposition: owner ? "accepted" : "proposed",
				riskLevel: "low",
				admissionSpecRevision: freshSpecRevision,
				...purpose,
				...stewardship,
				accountableOwnerType: owner?.type,
				accountableOwnerId: owner?.id,
				acceptanceContract: {
					version: 1,
					doneLooksLike:
						"Provide a cited answer or a clear next step in the language specified by the report; record the reporter's retest separately.",
				},
				sourceIntentId: `support:${ticket.id}`,
				createdAt: ticket.createdAt,
				acceptedAt: owner ? ticket.createdAt : null,
			})
			.onConflictDoNothing(),
		db.insert(supportTickets).values(ticket).onConflictDoNothing(),
	]);
	announceSupportChange(ticket);
	return getSupportTicket(db, ticket.orgId, ticket.id);
}

/** The update and its keyed comments and events share one atomic batch. */
export async function updateSupportTicket(
	db: DbQueryClient,
	old: SupportTicketRow,
	p: {
		key: string;
		actorId: string;
		actorType: "user" | "tedi" | "external_agent" | "system";
		now: string;
		patch: Partial<
			Pick<
				SupportTicketRow,
				| "report"
				| "consentReference"
				| "payloadDigest"
				| "draft"
				| "status"
				| "publicUpdates"
				| "reporterVerification"
				| "nextUpdateDue"
				| "escalationWorkItemId"
				| "interactionId"
			>
		>;
		commentId: string;
		commentBody: string;
		publicComment?: boolean;
		eventId: string;
	},
) {
	if (old.updateKeys.includes(p.key)) return old;
	if (old.updateKeys.length >= 200)
		throw new SupportStateError(
			"Support ticket update limit reached; file a new ticket",
		);
	const guard = and(
		eq(supportTickets.orgId, old.orgId),
		eq(supportTickets.id, old.id),
		eq(supportTickets.version, old.version + 1),
		sql`${supportTickets.updateKeys} ->> -1 = ${p.key}`,
		sql`NOT EXISTS (SELECT 1 FROM ${workEvents} WHERE ${workEvents.id} = ${p.eventId})`,
	);
	const workId = p.publicComment ? old.workItemId : old.mirrorWorkItemId;
	const orgId = p.publicComment ? old.orgId : old.platformOrgId;
	noteWorkItemChange(old.platformOrgId, old.mirrorWorkItemId);
	const [changed] = await db.batch([
		db
			.update(supportTickets)
			.set({
				...p.patch,
				version: old.version + 1,
				updateKeys: [...old.updateKeys, p.key],
				updatedAt: p.now,
			})
			.where(
				and(
					eq(supportTickets.orgId, old.orgId),
					eq(supportTickets.id, old.id),
					eq(supportTickets.version, old.version),
				),
			)
			.returning(),
		...[
			{ orgId: old.orgId, id: old.workItemId },
			{ orgId: old.platformOrgId, id: old.mirrorWorkItemId },
		].map((work) =>
			db
				.update(workItems)
				.set({
					// A ticket update never accepts work that is still in triage.
					disposition:
						(p.patch.status ?? old.status) === "resolved"
							? "completed"
							: sql<
									"proposed" | "accepted"
								>`CASE WHEN ${workItems.acceptedAt} IS NULL THEN 'proposed' ELSE 'accepted' END`,
					completedAt:
						(p.patch.status ?? old.status) === "resolved" ? p.now : null,
					deadline: p.patch.nextUpdateDue ?? old.nextUpdateDue,
					title: p.patch.report?.title,
					description: p.patch.report
						? JSON.stringify(permanentSupportReport(p.patch.report))
						: undefined,
					updatedAt: p.now,
					version: sql`${workItems.version}+1`,
				})
				.where(
					and(
						eq(workItems.orgId, work.orgId),
						eq(workItems.id, work.id),
						exists(
							db
								.select({ id: supportTickets.id })
								.from(supportTickets)
								.where(guard),
						),
					),
				),
		),
		db.run(sql`
			INSERT INTO ${workItemComments} (id, work_item_id, org_id, author_type, author_id, body, created_at)
			SELECT ${p.commentId}, ${workId}, ${orgId}, ${p.actorType}, ${p.actorId}, ${p.commentBody}, ${p.now}
			FROM ${supportTickets}
			WHERE ${guard}
			ON CONFLICT DO NOTHING
		`),
		db.run(sql`
			INSERT INTO ${workEvents} (id, org_id, work_item_id, event_type, actor_type, actor_id, occurred_at)
			SELECT ${p.eventId}, ${old.platformOrgId}, ${old.mirrorWorkItemId},
				'work.specification_updated', ${p.actorType}, ${p.actorId}, ${p.now}
			FROM ${supportTickets}
			WHERE ${and(guard, eq(supportTickets.mirrorDelivery, "delivered"))}
			ON CONFLICT DO NOTHING
		`),
	]);
	announceSupportChange(old);
	return changed[0] ?? null;
}

// Staff reads enforce expiry immediately. Strip only the expired snapshot,
// even when the ticket has changed since the preceding maintenance run.
export async function clearExpiredSupportDiagnostics(
	db: DbQueryClient,
	platformOrgId: string,
) {
	const rows = await db
		.update(supportTickets)
		.set({ report: sql`${supportTickets.report} - 'diagnostics'` })
		.where(
			and(
				eq(supportTickets.platformOrgId, platformOrgId),
				sql`(${supportTickets.report} #>> '{diagnostics,expiresAt}')::timestamptz <= now()`,
			),
		)
		.returning({ id: supportTickets.id });
	return rows.length;
}
