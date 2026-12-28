import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type {
	PersonalAgentEnrollment,
	PersonalAgentOutcome,
} from "@tedix/api-contract/schemas/personal-agent-inbound";
import { and, asc, eq, isNotNull, ne, notExists, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { noteWorkItemChange } from "../../core-store/work-change";
import type { DbQueryClient } from "../../query-client";
import {
	activeEnrollment,
	ENROLLMENT_NAMESPACE,
	enrollmentActive,
	jsonRead,
	jsonText,
} from "./predicates";
import { jsonParameter } from "../../core-store/pg-sql";
import { organizationMembers } from "../../schema-pg/tables/access";
import { userConfigs } from "../../schema-pg/tables/organizations";
import { tediEmailAddresses } from "../../schema-pg/tables/tedi-email";
import { workEvents } from "../../schema-pg/tables/work";

export async function getPersonalAgentEmailDestination(
	db: DbQueryClient,
	e: PersonalAgentEnrollment,
) {
	if (!e.delivery?.email) return null;
	const [row] = await db
		.select({ to: organizationMembers.email, from: tediEmailAddresses.address })
		.from(organizationMembers)
		.innerJoin(
			tediEmailAddresses,
			and(
				eq(
					tediEmailAddresses.organizationId,
					organizationMembers.organizationId,
				),
				eq(tediEmailAddresses.status, "active"),
			),
		)
		.where(
			and(
				eq(organizationMembers.organizationId, e.orgId),
				eq(organizationMembers.id, e.delivery.email.memberId),
				eq(organizationMembers.kind, "external_agent"),
				eq(organizationMembers.status, "active"),
				eq(organizationMembers.representedUserId, e.representedUserId),
				isNotNull(organizationMembers.userId),
				ne(organizationMembers.userId, e.representedUserId),
				eq(tediEmailAddresses.id, e.delivery.email.senderAddressId),
			),
		)
		.limit(1);
	return row ?? null;
}

export async function claimPersonalAgentEmail(
	db: DbQueryClient,
	e: PersonalAgentEnrollment,
	outcome: PersonalAgentOutcome,
) {
	noteWorkItemChange(e.orgId, outcome.workItemId);
	const cfg = alias(userConfigs, "cfg");
	const rows = await db
		.insert(workEvents)
		.select(
			db
				.select({
					id: sql<string>`${`${outcome.id}:email`}`.as("id"),
					orgId: sql<string>`${e.orgId}`.as("org_id"),
					workItemId: sql<string>`${outcome.workItemId}`.as("work_item_id"),
					eventType: sql<string>`'personal_agent.outcome_email'`.as(
						"event_type",
					),
					actorType: sql<"system">`'system'`.as("actor_type"),
					actorId: sql<string>`'personal-agent-outbound'`.as("actor_id"),
					payload: sql<
						Record<string, JsonValue>
					>`${jsonParameter({ outcomeId: outcome.id, status: "sending_or_unknown" })}`.as(
						"payload",
					),
					occurredAt: sql<string>`${new Date().toISOString()}`.as(
						"occurred_at",
					),
				})
				.from(cfg)
				.where(
					and(
						activeEnrollment(e.representedUserId, `${e.orgId}:${e.id}`),
						sql`${jsonRead(cfg.value, ["delivery", "email", "memberId"])}=${e.delivery?.email?.memberId ?? null}`,
						sql`${jsonRead(cfg.value, ["delivery", "email", "senderAddressId"])}=${e.delivery?.email?.senderAddressId ?? null}`,
					),
				),
		)
		.onConflictDoNothing({ target: workEvents.id })
		.returning({ id: workEvents.id });
	return rows.length === 1;
}

export async function finishPersonalAgentEmail(
	db: DbQueryClient,
	orgId: string,
	outcomeId: string,
	result: {
		status: "sent" | "sending_or_unknown";
		messageId?: string;
	},
) {
	await db
		.update(workEvents)
		.set({
			payload: { outcomeId, ...result },
			occurredAt: new Date().toISOString(),
		})
		.where(
			and(eq(workEvents.orgId, orgId), eq(workEvents.id, `${outcomeId}:email`)),
		);
}

export function listPendingPersonalAgentEmails(db: DbQueryClient, limit = 50) {
	const o = alias(workEvents, "o");
	const cfg = alias(userConfigs, "cfg");
	const d = alias(workEvents, "d");
	return db
		.select({
			orgId: sql<string>`${o.orgId}`.as("orgId"),
			payload: jsonText(o.payload).as("payload"),
			enrollment: jsonText(cfg.value).as("enrollment"),
		})
		.from(o)
		.innerJoin(
			cfg,
			and(
				eq(cfg.namespace, ENROLLMENT_NAMESPACE),
				sql`${cfg.userId}=${jsonRead(o.payload, ["decidedBy"])}`,
				sql`${cfg.key}=${o.orgId} || ':' || ${jsonRead(o.payload, ["sourceAgentId"])}`,
			),
		)
		.where(
			and(
				// Literal, not a bound value: only then can the planner use the
				// partial idx_work_events_personal_outcome_sequence.
				sql`${o.eventType} = 'personal_agent.outcome_recorded'`,
				enrollmentActive(cfg.value),
				sql`${jsonRead(cfg.value, ["delivery", "email"])} IS NOT NULL`,
				notExists(
					db
						.select({ one: sql`1` })
						.from(d)
						.where(and(eq(d.orgId, o.orgId), sql`${d.id}=${o.id} || ':email'`)),
				),
			),
		)
		.orderBy(asc(o.sequence))
		.limit(limit);
}
