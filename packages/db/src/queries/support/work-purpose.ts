import { and, eq, sql } from "drizzle-orm";
import { noteWorkItemChange } from "../../core-store/work-change";
import type { DbQueryClient } from "../../query-client";
import type { SupportTicketRow } from "../../schema-pg/tables/platform";
import { projects, workEvents, workItems } from "../../schema-pg/tables/work";
import { workItemPurposeFor } from "../work-items/purpose";

/** Generate a new 32-character lowercase hex revision for each insert. */
export const freshSpecRevision = sql`replace(gen_random_uuid()::text, '-', '')`;

export async function supportWorkPurpose(
	db: DbQueryClient,
	orgId: string,
	projectId: string,
	now: string,
) {
	const [project] = await db
		.select({ objectiveId: projects.objectiveId })
		.from(projects)
		.where(and(eq(projects.orgId, orgId), eq(projects.id, projectId)))
		.limit(1);
	if (project?.objectiveId)
		return {
			objectiveId: project.objectiveId,
			workClass: "objective" as const,
			purposeExceptionExpiresAt: null,
		};
	return {
		objectiveId: null,
		...workItemPurposeFor({ workClass: "maintenance", now: new Date(now) }),
	};
}

/** Repair only the incomplete purpose emitted by the original Support intake. */
export async function repairSupportWorkPurpose(
	db: DbQueryClient,
	ticket: SupportTicketRow,
	p: { sourceEventId: string; mirrorEventId: string; now: string },
) {
	for (const target of [
		{
			orgId: ticket.orgId,
			id: ticket.workItemId,
			eventId: p.sourceEventId,
			intent: `support:${ticket.id}`,
		},
		{
			orgId: ticket.platformOrgId,
			id: ticket.mirrorWorkItemId,
			eventId: p.mirrorEventId,
			intent: `support-mirror:${ticket.id}`,
		},
	]) {
		const [work] = await db
			.select({
				workClass: workItems.workClass,
				objectiveId: workItems.objectiveId,
				purposeExceptionExpiresAt: workItems.purposeExceptionExpiresAt,
				disposition: workItems.disposition,
				projectId: workItems.projectId,
				version: workItems.version,
			})
			.from(workItems)
			.where(
				and(
					eq(workItems.orgId, target.orgId),
					eq(workItems.id, target.id),
					eq(workItems.sourceIntentId, target.intent),
				),
			)
			.limit(1);
		if (
			!work ||
			work.workClass !== "maintenance" ||
			work.objectiveId ||
			work.purposeExceptionExpiresAt ||
			work.disposition === "completed" ||
			work.disposition === "cancelled" ||
			!work.projectId
		)
			continue;
		const purpose = await supportWorkPurpose(
			db,
			target.orgId,
			work.projectId,
			p.now,
		);
		noteWorkItemChange(target.orgId, target.id);
		await db.batch([
			db
				.update(workItems)
				.set({
					...purpose,
					admissionSpecRevision: target.eventId,
					updatedAt: p.now,
					version: sql`${workItems.version} + 1`,
				})
				.where(
					and(
						eq(workItems.orgId, target.orgId),
						eq(workItems.id, target.id),
						eq(workItems.version, work.version),
					),
				),
			db.run(sql`
				INSERT INTO ${workEvents} (id, org_id, work_item_id, event_type, actor_type, actor_id, occurred_at)
				SELECT ${target.eventId}, ${target.orgId}, ${target.id},
					'work.specification_updated', 'system', 'support-intake', ${p.now}
				FROM ${workItems}
				WHERE ${workItems.orgId} = ${target.orgId}
					AND ${workItems.id} = ${target.id}
					AND ${workItems.admissionSpecRevision} = ${target.eventId}
				ON CONFLICT DO NOTHING
			`),
		]);
	}
}
