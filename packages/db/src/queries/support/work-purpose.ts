import { and, eq, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { coreStore, jsonParameter } from "../../core-store/dialect";
import { noteWorkItemChange } from "../../core-store/work-change";
import type { DbQueryClient } from "../../query-client";
import { projects as schemaProjects } from "../../schema/projects";
import type { SupportTicketRow } from "../../schema/support";
import { workEvents as schemaWorkEvents } from "../../schema/work-events";
import {
	workItems as schemaWorkItems,
	workItemStoredColumns,
} from "../../schema/work-items";
import { workItemPurposeFor } from "../work-items/purpose";

/** A fresh admission spec revision, 32 lowercase hex characters on both stores. */
export function freshSpecRevision(db: DbQueryClient) {
	return coreStore(db) === "postgres"
		? sql`replace(gen_random_uuid()::text, '-', '')`
		: sql`lower(hex(randomblob(16)))`;
}

export async function supportWorkPurpose(
	db: DbQueryClient,
	orgId: string,
	projectId: string,
	now: string,
) {
	const projects = coreTable(db, schemaProjects);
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
	const workItems = coreTable(db, schemaWorkItems);
	const workEvents = coreTable(db, schemaWorkEvents);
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
			.select(workItemStoredColumns)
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
			db
				.insert(workEvents)
				.select(
					db
						.select({
							id: sql<string>`${target.eventId}`.as("id"),
							orgId: sql<string>`${target.orgId}`.as("org_id"),
							workItemId: sql<string>`${target.id}`.as("work_item_id"),
							attemptId: sql<null>`NULL`.as("attempt_id"),
							eventType: sql<string>`'work.specification_updated'`.as(
								"event_type",
							),
							actorType: sql<"system">`'system'`.as("actor_type"),
							actorId: sql<string>`'support-intake'`.as("actor_id"),
							actorSessionId: sql<null>`NULL`.as("actor_session_id"),
							payload: sql`${jsonParameter(db, {})}`.as("payload"),
							occurredAt: sql<string>`${p.now}`.as("occurred_at"),
						})
						.from(workItems)
						.where(
							and(
								eq(workItems.orgId, target.orgId),
								eq(workItems.id, target.id),
								eq(workItems.admissionSpecRevision, target.eventId),
							),
						),
				)
				.onConflictDoNothing(),
		]);
	}
}
