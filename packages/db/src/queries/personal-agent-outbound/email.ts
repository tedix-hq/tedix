import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type {
	PersonalAgentEnrollment,
	PersonalAgentOutcome,
} from "@tedix/api-contract/schemas/personal-agent-inbound";
import { and, asc, eq, isNotNull, ne, notExists, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { jsonParameter } from "../../core-store/dialect";
import { noteWorkItemChange } from "../../core-store/work-change";
import type { DbQueryClient } from "../../query-client";
import { organizationMembers } from "../../schema/organization-members";
import { tediEmailAddresses } from "../../schema/tedi-email";
import { userConfigs } from "../../schema/user-configs";
import { workEvents as d1WorkEvents } from "../../schema/work-events";
import {
	activeEnrollment,
	ENROLLMENT_NAMESPACE,
	enrollmentActive,
	jsonRead,
	jsonText,
	outboundAlias,
} from "./predicates";

export async function getPersonalAgentEmailDestination(
	db: DbQueryClient,
	e: PersonalAgentEnrollment,
) {
	if (!e.delivery?.email) return null;
	const m = coreTable(db, organizationMembers);
	const a = coreTable(db, tediEmailAddresses);
	const [row] = await db
		.select({ to: m.email, from: a.address })
		.from(m)
		.innerJoin(
			a,
			and(eq(a.organizationId, m.organizationId), eq(a.status, "active")),
		)
		.where(
			and(
				eq(m.organizationId, e.orgId),
				eq(m.id, e.delivery.email.memberId),
				eq(m.kind, "external_agent"),
				eq(m.status, "active"),
				eq(m.representedUserId, e.representedUserId),
				isNotNull(m.userId),
				ne(m.userId, e.representedUserId),
				eq(a.id, e.delivery.email.senderAddressId),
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
	const workEvents = coreTable(db, d1WorkEvents);
	const cfg = outboundAlias(db, userConfigs, "cfg");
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
					>`${jsonParameter(db, { outcomeId: outcome.id, status: "sending_or_unknown" })}`.as(
						"payload",
					),
					occurredAt: sql<string>`${new Date().toISOString()}`.as(
						"occurred_at",
					),
				})
				.from(cfg)
				.where(
					and(
						activeEnrollment(db, e.representedUserId, `${e.orgId}:${e.id}`),
						sql`${jsonRead(db, cfg.value, ["delivery", "email", "memberId"])}=${e.delivery?.email?.memberId ?? null}`,
						sql`${jsonRead(db, cfg.value, ["delivery", "email", "senderAddressId"])}=${e.delivery?.email?.senderAddressId ?? null}`,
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
	const workEvents = coreTable(db, d1WorkEvents);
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
	const o = outboundAlias(db, d1WorkEvents, "o");
	const cfg = outboundAlias(db, userConfigs, "cfg");
	const d = outboundAlias(db, d1WorkEvents, "d");
	return db
		.select({
			orgId: sql<string>`${o.orgId}`.as("orgId"),
			payload: jsonText(db, o.payload).as("payload"),
			enrollment: jsonText(db, cfg.value).as("enrollment"),
		})
		.from(o)
		.innerJoin(
			cfg,
			and(
				eq(cfg.namespace, ENROLLMENT_NAMESPACE),
				sql`${cfg.userId}=${jsonRead(db, o.payload, ["decidedBy"])}`,
				sql`${cfg.key}=${o.orgId} || ':' || ${jsonRead(db, o.payload, ["sourceAgentId"])}`,
			),
		)
		.where(
			and(
				// Literal, not a bound value: only then can the planner use the
				// partial idx_work_events_personal_outcome_sequence.
				sql`${o.eventType} = 'personal_agent.outcome_recorded'`,
				enrollmentActive(db, cfg.value),
				sql`${jsonRead(db, cfg.value, ["delivery", "email"])} IS NOT NULL`,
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
