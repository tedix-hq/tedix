import { and, desc, eq, exists, lt, ne, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import type { DbQueryClient } from "../../query-client";
import { coreTable } from "../../core-store/client";
import { anyIds, jsonRead } from "../../core-store/dialect";
import {
	type WorkInteractionReplyDraft,
	type WorkInteractionResponse,
	workInteractionReplyDrafts as draftsTable,
	workInteractionResponses as responsesTable,
	workInteractions as interactionsTable,
} from "../../schema/work-interactions";
import { DECISION_CAPTURE_SCHEMA, USER_REPLY_SOURCE } from "./reply-drafts";

export interface GetLatestReplyDraftParams {
	orgId: string;
	interactionId: string;
}

export function buildLatestReplyDraftsStatement(
	db: DbQueryClient,
	orgId: string,
	interactionIds: readonly string[],
) {
	const workInteractionReplyDrafts = coreTable(db, draftsTable);
	return db
		.select()
		.from(workInteractionReplyDrafts)
		.where(
			and(
				eq(workInteractionReplyDrafts.orgId, orgId),
				anyIds(db, workInteractionReplyDrafts.interactionId, interactionIds),
				sql`${workInteractionReplyDrafts.id} = (SELECT latest.id FROM work_interaction_reply_drafts latest WHERE latest.org_id = ${orgId} AND latest.interaction_id = ${workInteractionReplyDrafts.interactionId} ORDER BY latest.created_at DESC, latest.id DESC LIMIT 1)`,
			),
		);
}

export async function getLatestReplyDraft(
	db: DbQueryClient,
	p: GetLatestReplyDraftParams,
): Promise<WorkInteractionReplyDraft | null> {
	const workInteractionReplyDrafts = coreTable(db, draftsTable);
	const [row] = await db
		.select()
		.from(workInteractionReplyDrafts)
		.where(
			and(
				eq(workInteractionReplyDrafts.orgId, p.orgId),
				eq(workInteractionReplyDrafts.interactionId, p.interactionId),
			),
		)
		.orderBy(
			desc(workInteractionReplyDrafts.createdAt),
			desc(workInteractionReplyDrafts.id),
		)
		.limit(1);
	return row ?? null;
}

export interface CountConsecutiveAutoRepliesParams {
	orgId: string;
	/** The question being drafted for; it is never counted itself. */
	interactionId: string;
	/** The question's target user. */
	targetUserId: string;
	/** The question's `metadata.sessionId`. */
	sessionId: string;
	/** The question's `created_at`: only earlier questions are counted. */
	createdAt: string;
	/** Stop counting here; the caller only compares against this budget. */
	limit: number;
}

type ConsecutiveRow = { has_auto: number; user_replied: number };

/**
 * The per-session auto-send budget in use: walks the session's earlier
 * decision-capture questions (same org, target user, `metadata.sessionId`),
 * newest first, excluding `interactionId`, and counts while a question has an
 * `auto` draft and no `user-reply` answer from the target user. The walk stops
 * at the first question the user answered themselves or that has no auto
 * draft, so a user reply resets the budget. Reads at most `limit` rows.
 */
export async function countConsecutiveAutoReplies(
	db: DbQueryClient,
	p: CountConsecutiveAutoRepliesParams,
): Promise<number> {
	if (p.limit <= 0) return 0;
	const q = sessionQuestions(db);
	const d = alias(coreTable(db, draftsTable), "d");
	const r = alias(coreTable(db, responsesTable), "r");
	const rows: ConsecutiveRow[] = await db
		.select({
			has_auto: sql<number>`${exists(
				db
					.select({ one: sql`1` })
					.from(d)
					.where(
						and(
							eq(d.orgId, q.orgId),
							eq(d.interactionId, q.id),
							eq(d.delivery, "auto"),
						),
					),
			)}`.as("has_auto"),
			user_replied: sql<number>`${exists(
				db
					.select({ one: sql`1` })
					.from(r)
					.where(
						and(
							eq(r.orgId, q.orgId),
							eq(r.interactionId, q.id),
							eq(r.responderType, "user"),
							eq(r.responderId, p.targetUserId),
							sql`${jsonRead(db, r.metadata, ["source"])} = ${USER_REPLY_SOURCE}`,
						),
					),
			)}`.as("user_replied"),
		})
		.from(q)
		.where(earlierSessionQuestions(db, q, p))
		.orderBy(desc(q.createdAt), desc(q.id))
		.limit(p.limit);
	let count = 0;
	for (const row of rows) {
		if (!Number(row.has_auto) || Number(row.user_replied)) break;
		count++;
	}
	return count;
}

export interface GetPreviousSessionDraftTurnTypeParams {
	orgId: string;
	/** The current question; only questions before it count. */
	interactionId: string;
	targetUserId: string;
	sessionId: string;
	createdAt: string;
}

/**
 * The turn type of the latest draft on the session's decision-capture question
 * just before `interactionId` (same org, target user and `metadata.sessionId`);
 * null when there is no earlier question, it has no draft, or no turn type.
 */
export async function getPreviousSessionDraftTurnType(
	db: DbQueryClient,
	p: GetPreviousSessionDraftTurnTypeParams,
): Promise<string | null> {
	const q = sessionQuestions(db);
	const d = alias(coreTable(db, draftsTable), "d");
	const [row] = await db
		.select({
			turn_type: sql<string | null>`${db
				.select({ turnType: d.turnType })
				.from(d)
				.where(and(eq(d.orgId, q.orgId), eq(d.interactionId, q.id)))
				.orderBy(desc(d.createdAt), desc(d.id))
				.limit(1)}`.as("turn_type"),
		})
		.from(q)
		.where(earlierSessionQuestions(db, q, p))
		.orderBy(desc(q.createdAt), desc(q.id))
		.limit(1);
	return row?.turn_type ?? null;
}

const sessionQuestions = (db: object) =>
	alias(coreTable(db, interactionsTable), "q");

/** The session's decision-capture questions before the current one. */
function earlierSessionQuestions(
	db: object,
	q: ReturnType<typeof sessionQuestions>,
	p: GetPreviousSessionDraftTurnTypeParams,
) {
	return and(
		eq(q.orgId, p.orgId),
		eq(q.targetType, "user"),
		eq(q.targetId, p.targetUserId),
		eq(q.kind, "question"),
		ne(q.id, p.interactionId),
		sql`${jsonRead(db, q.metadata, ["schema"])} = ${DECISION_CAPTURE_SCHEMA}`,
		sql`${jsonRead(db, q.metadata, ["sessionId"])} = ${p.sessionId}`,
		or(
			lt(q.createdAt, p.createdAt),
			and(eq(q.createdAt, p.createdAt), lt(q.id, p.interactionId)),
		),
	);
}

/** The tedi response an auto-delivered draft became, or null. */
export async function getAutoReplyResponse(
	db: DbQueryClient,
	p: { orgId: string; interactionId: string; draftId: string },
): Promise<WorkInteractionResponse | null> {
	const workInteractionResponses = coreTable(db, responsesTable);
	const [row] = await db
		.select()
		.from(workInteractionResponses)
		.where(
			and(
				eq(workInteractionResponses.orgId, p.orgId),
				eq(workInteractionResponses.interactionId, p.interactionId),
				eq(workInteractionResponses.responderType, "tedi"),
				sql`${jsonRead(db, workInteractionResponses.metadata, ["draftId"])}=${p.draftId}`,
				sql`${jsonRead(db, workInteractionResponses.metadata, ["draftOutcome"])}='auto'`,
			),
		)
		.limit(1);
	return row ?? null;
}
