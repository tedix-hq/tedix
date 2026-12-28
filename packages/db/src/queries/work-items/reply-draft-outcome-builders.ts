import { jsonRead } from "../../core-store/pg-sql";
import {
	workInteractionReplyDrafts,
	workInteractionResponses,
	workInteractions,
} from "../../schema-pg/tables/work-interactions";
import {
	and,
	asc,
	eq,
	exists,
	gt,
	gte,
	notInArray,
	or,
	sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { DbQueryClient } from "../../query-client";
import {
	AUTO_REPLY_FOLLOW_CLASSES,
	AUTO_REPLY_NEUTRAL_CLASSES,
	DECISION_CAPTURE_SCHEMA,
	type ReplyDraftDelivery,
	USER_REPLY_SOURCE,
} from "./reply-drafts";

/** Narrows {@link draftOutcomes}; an omitted field does not filter. */
interface DraftOutcomeScope {
	orgId?: string;
	targetUserId?: string;
	since?: string;
}

/**
 * One row per draft for the target user's questions created at or after
 * `since`: its outcome (the earliest citing answer's `draftOutcome`), delivery,
 * auto follow-up `replyClass`, whether the agent declined it, its drafter and
 * how long after the question it landed (`reply_seconds`).
 */
export function draftOutcomes(db: DbQueryClient, p: DraftOutcomeScope) {
	const d = alias(workInteractionReplyDrafts, "d");
	const i = alias(workInteractions, "i");
	const r = alias(workInteractionResponses, "r");
	const u = alias(workInteractionResponses, "u");
	const n = alias(workInteractions, "n");
	const outcome = db
		.select({ outcome: jsonRead(r.metadata, ["draftOutcome"]) })
		.from(r)
		.where(
			and(
				eq(r.orgId, d.orgId),
				eq(r.interactionId, d.interactionId),
				eq(r.responderType, "user"),
				eq(r.responderId, i.targetId),
				sql`${jsonRead(r.metadata, ["draftId"])} = ${d.id}`,
			),
		)
		.orderBy(asc(r.respondedAt), asc(r.id))
		.limit(1);
	const nextSessionQuestion = db
		.select({ id: n.id })
		.from(n)
		.where(
			and(
				eq(n.orgId, i.orgId),
				eq(n.targetType, "user"),
				eq(n.targetId, i.targetId),
				eq(n.kind, "question"),
				sql`${jsonRead(n.metadata, ["schema"])} = ${DECISION_CAPTURE_SCHEMA}`,
				sql`${jsonRead(n.metadata, ["sessionId"])} = ${jsonRead(i.metadata, ["sessionId"])}`,
				or(
					gt(n.createdAt, i.createdAt),
					and(eq(n.createdAt, i.createdAt), gt(n.id, i.id)),
				),
			),
		)
		.orderBy(asc(n.createdAt), asc(n.id))
		.limit(1);
	const followup = db
		.select({
			replyClass: sql`coalesce(${jsonRead(u.metadata, ["replyClass"])}, '')`,
		})
		.from(u)
		.where(
			and(
				eq(u.orgId, d.orgId),
				eq(u.responderType, "user"),
				eq(u.responderId, i.targetId),
				sql`(${jsonRead(u.metadata, ["source"])} = ${USER_REPLY_SOURCE} OR ${jsonRead(u.metadata, ["corrects"], "json")} IS NOT NULL)`,
				sql`${u.interactionId} IN (${d.interactionId}, ${nextSessionQuestion})`,
			),
		)
		.orderBy(asc(u.respondedAt), asc(u.id))
		.limit(1);
	const declined = db
		.select({ one: sql`1` })
		.from(n)
		.where(
			and(
				eq(n.orgId, i.orgId),
				eq(n.targetType, "user"),
				eq(n.targetId, i.targetId),
				eq(n.kind, "question"),
				sql`${jsonRead(n.metadata, ["priorDraft", "draftId"])} = ${d.id}`,
				sql`${jsonRead(n.metadata, ["priorDraft", "draftOutcome"])} = 'rejected'`,
			),
		);
	return db
		.select({
			draftId: sql<string>`${d.id}`.as("draft_id"),
			orgId: sql<string>`${d.orgId}`.as("org_id"),
			targetId: sql<string>`${i.targetId}`.as("target_id"),
			turnType: sql<string | null>`${d.turnType}`.as("turn_type"),
			drafterId: sql<string>`${d.drafterId}`.as("drafter_id"),
			createdAt: sql<string>`${d.createdAt}`.as("created_at"),
			replySeconds:
				sql<number>`extract(epoch FROM (${d.createdAt})::timestamp - (${i.createdAt})::timestamp)`.as(
					"reply_seconds",
				),
			outcome: sql<string | null>`${outcome}`.as("outcome"),
			delivery: sql<ReplyDraftDelivery>`${d.delivery}`.as("delivery"),
			followup: sql<
				string | null
			>`CASE WHEN ${d.delivery} = 'auto' THEN ${followup} END`.as("followup"),
			rejected:
				sql<number>`CASE WHEN ${d.delivery} = 'auto' AND ${exists(declined)} THEN 1 ELSE 0 END`.as(
					"rejected",
				),
		})
		.from(d)
		.innerJoin(i, and(eq(i.orgId, d.orgId), eq(i.id, d.interactionId)))
		.where(
			and(
				p.orgId === undefined ? undefined : eq(d.orgId, p.orgId),
				eq(i.targetType, "user"),
				p.targetUserId === undefined
					? undefined
					: eq(i.targetId, p.targetUserId),
				p.since === undefined ? undefined : gte(d.createdAt, p.since),
			),
		);
}

type DraftOutcomeRows = ReturnType<ReturnType<typeof draftOutcomes>["as"]>;

/**
 * An auto draft the agent declined, or whose follow-up was neither a follow
 * nor a neutral class.
 */
export function overriddenDraft(o: DraftOutcomeRows) {
	return sql`(${o.rejected} = 1 OR (${o.followup} IS NOT NULL AND ${notInArray(o.followup, [...AUTO_REPLY_FOLLOW_CLASSES])} AND ${notInArray(o.followup, [...AUTO_REPLY_NEUTRAL_CLASSES])}))`;
}
