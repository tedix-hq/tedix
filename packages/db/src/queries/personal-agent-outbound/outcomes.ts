import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { PersonalAgentOutcome } from "@tedix/api-contract/schemas/personal-agent-inbound";
import { and, asc, desc, eq, gt, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { noteWorkItemChange } from "../../core-store/work-change";
import type { DbQueryClient } from "../../query-client";
import { activeEnrollment, jsonRead, jsonText } from "./predicates";
import { jsonParameter } from "../../core-store/pg-sql";
import { userConfigs } from "../../schema-pg/tables/organizations";
import { workEvents, workItemComments } from "../../schema-pg/tables/work";

/** Outcome and its always-on Work comment commit together. Deterministic ids fence races. */
export async function recordPersonalAgentOutcome(
	db: DbQueryClient,
	orgId: string,
	outcome: PersonalAgentOutcome,
) {
	const cfg = alias(userConfigs, "cfg");
	noteWorkItemChange(orgId, outcome.workItemId);
	await db.batch([
		db
			.insert(workEvents)
			.select(
				db
					.select({
						id: sql<string>`${outcome.id}`.as("id"),
						orgId: sql<string>`${orgId}`.as("org_id"),
						workItemId: sql<string>`${outcome.workItemId}`.as("work_item_id"),
						eventType: sql<string>`'personal_agent.outcome_recorded'`.as(
							"event_type",
						),
						actorType: sql<"system">`'system'`.as("actor_type"),
						actorId: sql<string>`'personal-agent-outbound'`.as("actor_id"),
						payload: sql<
							Record<string, JsonValue>
						>`${jsonParameter(outcome)}`.as("payload"),
						occurredAt: sql<string>`${outcome.recordedAt}`.as("occurred_at"),
					})
					.from(cfg)
					.where(
						activeEnrollment(
							outcome.decidedBy,
							`${orgId}:${outcome.sourceAgentId}`,
						),
					),
			)
			.onConflictDoNothing({ target: workEvents.id }),
		db
			.insert(workItemComments)
			.select(
				db
					.select({
						id: workEvents.id,
						orgId: workEvents.orgId,
						workItemId: workEvents.workItemId,
						authorType: sql<"system">`'system'`.as("author_type"),
						authorId: sql<string>`'personal-agent-outbound'`.as("author_id"),
						body: jsonText(workEvents.payload).as("body"),
						metadata: sql<
							Record<string, JsonValue>
						>`jsonb_build_object('personalAgentOutcome', ${workEvents.payload})`.as(
							"metadata",
						),
						createdAt: workEvents.occurredAt,
					})
					.from(workEvents)
					.where(
						and(eq(workEvents.orgId, orgId), eq(workEvents.id, outcome.id)),
					),
			)
			.onConflictDoNothing({ target: workItemComments.id }),
	]);
}

export function listPersonalAgentOutcomes(
	db: DbQueryClient,
	p: {
		orgId: string;
		userId: string;
		enrollmentId: string;
		after?: number;
		limit?: number;
		workItemId?: string;
		newestFirst?: boolean;
	},
) {
	const d = alias(workEvents, "delivery");
	const a = alias(workEvents, "acknowledgement");
	const delivery = db
		.select({ status: jsonRead(d.payload, ["status"]).as("status") })
		.from(d)
		.where(
			and(
				eq(d.orgId, workEvents.orgId),
				eq(d.id, sql`${workEvents.id} || ':email'`),
			),
		)
		.limit(1);
	const acknowledgement = db
		.select({ at: a.occurredAt })
		.from(a)
		.where(
			and(
				eq(a.orgId, workEvents.orgId),
				eq(a.id, sql`${workEvents.id} || ':ack'`),
			),
		)
		.limit(1);
	return db
		.select({
			id: workEvents.id,
			sequence: workEvents.sequence,
			workItemId: workEvents.workItemId,
			payload: workEvents.payload,
			emailStatus: sql<string | null>`${delivery}`.as("email_status"),
			acknowledgedAt: sql<string | null>`${acknowledgement}`.as(
				"acknowledged_at",
			),
		})
		.from(workEvents)
		.where(
			and(
				eq(workEvents.orgId, p.orgId),
				eq(workEvents.eventType, "personal_agent.outcome_recorded"),
				sql`${jsonRead(workEvents.payload, ["sourceAgentId"])}=${p.enrollmentId}`,
				sql`${jsonRead(workEvents.payload, ["decidedBy"])}=${p.userId}`,
				p.workItemId ? eq(workEvents.workItemId, p.workItemId) : undefined,
				gt(workEvents.sequence, p.after ?? 0),
			),
		)
		.orderBy(
			p.newestFirst ? desc(workEvents.sequence) : asc(workEvents.sequence),
		)
		.limit(p.limit ?? 100);
}

export async function acknowledgePersonalAgentOutcome(
	db: DbQueryClient,
	p: {
		orgId: string;
		userId: string;
		enrollmentId: string;
		outcomeId: string;
		reminderId?: string;
	},
) {
	const cfg = alias(userConfigs, "cfg");
	const rows = await db
		.select({ workItemId: workEvents.workItemId })
		.from(workEvents)
		.where(
			and(
				eq(workEvents.orgId, p.orgId),
				eq(workEvents.id, p.outcomeId),
				eq(workEvents.eventType, "personal_agent.outcome_recorded"),
				sql`${jsonRead(workEvents.payload, ["sourceAgentId"])}=${p.enrollmentId}`,
				sql`${jsonRead(workEvents.payload, ["decidedBy"])}=${p.userId}`,
			),
		)
		.limit(1);
	if (!rows[0]) return false;
	noteWorkItemChange(p.orgId, rows[0].workItemId);
	await db
		.insert(workEvents)
		.select(
			db
				.select({
					id: sql<string>`${`${p.outcomeId}:ack`}`.as("id"),
					orgId: sql<string>`${p.orgId}`.as("org_id"),
					workItemId: sql<string>`${rows[0].workItemId}`.as("work_item_id"),
					eventType: sql<string>`'personal_agent.outcome_acknowledged'`.as(
						"event_type",
					),
					actorType: sql<"system">`'system'`.as("actor_type"),
					actorId: sql<string>`${`personal-agent:${p.enrollmentId}`}`.as(
						"actor_id",
					),
					payload: sql<
						Record<string, JsonValue>
					>`${jsonParameter({ outcomeId: p.outcomeId, sourceAgentId: p.enrollmentId, reminderId: p.reminderId ?? null, evidenceSource: "agent_report" })}`.as(
						"payload",
					),
					occurredAt: sql<string>`${new Date().toISOString()}`.as(
						"occurred_at",
					),
				})
				.from(cfg)
				.where(activeEnrollment(p.userId, `${p.orgId}:${p.enrollmentId}`)),
		)
		.onConflictDoNothing({ target: workEvents.id });
	return true;
}
