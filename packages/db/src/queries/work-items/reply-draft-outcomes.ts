import { and, asc, desc, eq, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import type { DbQueryClient } from "../../query-client";
import { coreTable } from "../../core-store/client";
import { tedis } from "../../schema/tedis";
import { draftOutcomes, overriddenDraft } from "./reply-draft-outcome-builders";
import type {
	AUTO_REPLY_FOLLOW_CLASSES,
	AUTO_REPLY_NEUTRAL_CLASSES,
} from "./reply-drafts";

/** Turn type of a steering draft (`AGENT_REPLY_STEER_TURN_TYPE`). */
const STEER_TURN_TYPE = "steer";

export interface GetReplyDraftAcceptanceParams {
	orgId: string;
	/** The human whose questions were drafted for (the interaction target). */
	targetUserId: string;
	/** Inclusive lower bound on draft creation time (ISO-8601). */
	since?: string;
}

export interface ReplyDraftAcceptanceOptions {
	minRate: number;
	minDrafts: number;
}

export interface ReplyDraftAcceptanceResult {
	turnType: string | null;
	/** Every draft proposed for this turn type. */
	drafts: number;
	/** Drafts the target user answered with, citing the draft. */
	decided: number;
	accepted: number;
	edited: number;
	replaced: number;
	/** accepted / decided; 0 when nothing is decided. */
	rate: number;
	/** decided ≥ minDrafts and rate ≥ minRate. */
	eligible: boolean;
	/** Drafts with `delivery = auto`. */
	autoSent: number;
	/** Auto drafts the user followed up on (a `user-reply` answer). */
	autoFollowedUp: number;
	/**
	 * Auto drafts whose user follow-up was neither a follow nor a neutral
	 * class, or that the agent's next turn declined (`priorDraft` rejected).
	 */
	overridden: number;
	/** overridden / autoSent; 0 when nothing was auto-sent. */
	overrideRate: number;
}

type AcceptanceRow = {
	turn_type: string | null;
	draft_count: number;
	accepted_count: number;
	edited_count: number;
	replaced_count: number;
	auto_count: number;
	auto_followed_count: number;
	overridden_count: number;
};

/**
 * Draft acceptance per turn type for one target user. A draft's outcome is the
 * `draftOutcome` of the earliest response by that user citing the draft id;
 * drafts nobody answered with count toward `drafts` but not `decided`, so an
 * ignored draft can never earn eligibility.
 *
 * An `auto` draft's follow-up is the earliest `user-reply` answer (or a
 * correction of the tedi's auto reply, `metadata.corrects`) by the target
 * user on its own question or on the session's next decision-capture
 * question (same target user and `metadata.sessionId`, created after it). It
 * is overridden when that answer's `replyClass` is missing or not one of
 * {@link AUTO_REPLY_FOLLOW_CLASSES} or {@link AUTO_REPLY_NEUTRAL_CLASSES}. It
 * is also overridden when the agent's next turn declined it: a later question
 * carries `metadata.priorDraft` {draftId, draftOutcome: "rejected"}, written
 * by the capture hook as agent-sourced, not as the user's answer.
 */
export async function getReplyDraftAcceptance(
	db: DbQueryClient,
	p: GetReplyDraftAcceptanceParams,
	options: ReplyDraftAcceptanceOptions,
): Promise<ReplyDraftAcceptanceResult[]> {
	const outcomes = draftOutcomes(db, p).as("outcomes");
	const draftCount = sql<number>`count(*)`.as("draft_count");
	const rows: AcceptanceRow[] = await db
		.select({
			turn_type: outcomes.turnType,
			draft_count: draftCount,
			accepted_count:
				sql<number>`sum(CASE WHEN ${outcomes.outcome} = 'accepted' THEN 1 ELSE 0 END)`.as(
					"accepted_count",
				),
			edited_count:
				sql<number>`sum(CASE WHEN ${outcomes.outcome} = 'edited' THEN 1 ELSE 0 END)`.as(
					"edited_count",
				),
			replaced_count:
				sql<number>`sum(CASE WHEN ${outcomes.outcome} = 'replaced' THEN 1 ELSE 0 END)`.as(
					"replaced_count",
				),
			auto_count:
				sql<number>`sum(CASE WHEN ${outcomes.delivery} = 'auto' THEN 1 ELSE 0 END)`.as(
					"auto_count",
				),
			auto_followed_count:
				sql<number>`sum(CASE WHEN ${outcomes.followup} IS NOT NULL THEN 1 ELSE 0 END)`.as(
					"auto_followed_count",
				),
			overridden_count:
				sql<number>`sum(CASE WHEN ${overriddenDraft(outcomes)} THEN 1 ELSE 0 END)`.as(
					"overridden_count",
				),
		})
		.from(outcomes)
		.groupBy(outcomes.turnType)
		.orderBy(desc(sql`draft_count`), asc(outcomes.turnType));
	return rows.map((row) => {
		const accepted = Number(row.accepted_count ?? 0);
		const edited = Number(row.edited_count ?? 0);
		const replaced = Number(row.replaced_count ?? 0);
		const decided = accepted + edited + replaced;
		const rate = decided > 0 ? accepted / decided : 0;
		const autoSent = Number(row.auto_count ?? 0);
		const overridden = Number(row.overridden_count ?? 0);
		return {
			turnType: row.turn_type,
			drafts: Number(row.draft_count),
			decided,
			accepted,
			edited,
			replaced,
			rate,
			eligible: decided >= options.minDrafts && rate >= options.minRate,
			autoSent,
			autoFollowedUp: Number(row.auto_followed_count ?? 0),
			overridden,
			overrideRate: autoSent > 0 ? overridden / autoSent : 0,
		};
	});
}

export interface GetReplyDraftLeaderboardParams extends GetReplyDraftAcceptanceParams {
	since: string;
	/** Start of "today"; at or after `since`. */
	todaySince: string;
}

export interface ReplyDraftScore {
	/** Drafts the tedi wrote (each one answers a knock). */
	answered: number;
	/** Auto drafts sent without review. */
	autoSent: number;
	/** Auto drafts not overridden, plus review drafts accepted as written. */
	stood: number;
	/** Edited or replaced drafts, plus overridden auto drafts. */
	corrected: number;
	/** Steering drafts (turn type `steer`). */
	steered: number;
	/** Mean seconds from the question to the draft; null with no drafts. */
	avgReplySeconds: number | null;
}

export interface ReplyDraftLeaderboardResult {
	tediId: string;
	name: string;
	avatar: string | null;
	week: ReplyDraftScore;
	today: ReplyDraftScore;
}

type ScoreColumn =
	`${"w" | "t"}_${"answered" | "auto" | "stood" | "corrected" | "steered" | "reply_seconds"}`;
type LeaderboardRow = {
	drafter_id: string;
	tedi_name: string | null;
	tedi_avatar: string | null;
} & Record<ScoreColumn, number | null>;

/**
 * Per drafting tedi, how its replies to the target user's questions fared
 * since `since` and since `todaySince`, ranked by replies that stood. Uses the
 * same outcome rules as {@link getReplyDraftAcceptance}.
 */
export async function getReplyDraftLeaderboard(
	db: DbQueryClient,
	p: GetReplyDraftLeaderboardParams,
): Promise<ReplyDraftLeaderboardResult[]> {
	const o = draftOutcomes(db, p).as("o");
	const t = alias(coreTable(db, tedis), "t");
	const overridden = overriddenDraft(o);
	const stood = sql`((${o.delivery} = 'auto' AND NOT ${overridden}) OR (coalesce(${o.delivery}, '') <> 'auto' AND ${o.outcome} = 'accepted'))`;
	const corrected = sql`(${o.outcome} IN ('edited', 'replaced') OR (${o.delivery} = 'auto' AND ${overridden}))`;
	const today = sql`${o.createdAt} >= ${p.todaySince}`;
	const steered = sql`${o.turnType} = ${STEER_TURN_TYPE}`;
	const rows: LeaderboardRow[] = await db
		.select({
			drafter_id: o.drafterId,
			tedi_name: sql<string | null>`${t.name}`.as("tedi_name"),
			tedi_avatar: sql<string | null>`${t.avatar}`.as("tedi_avatar"),
			w_answered: sql<number>`count(*)`.as("w_answered"),
			w_auto:
				sql<number>`sum(CASE WHEN ${o.delivery} = 'auto' THEN 1 ELSE 0 END)`.as(
					"w_auto",
				),
			w_stood: sql<number>`sum(CASE WHEN ${stood} THEN 1 ELSE 0 END)`.as(
				"w_stood",
			),
			w_corrected:
				sql<number>`sum(CASE WHEN ${corrected} THEN 1 ELSE 0 END)`.as(
					"w_corrected",
				),
			w_steered: sql<number>`sum(CASE WHEN ${steered} THEN 1 ELSE 0 END)`.as(
				"w_steered",
			),
			w_reply_seconds: sql<number | null>`avg(${o.replySeconds})`.as(
				"w_reply_seconds",
			),
			t_answered: sql<number>`sum(CASE WHEN ${today} THEN 1 ELSE 0 END)`.as(
				"t_answered",
			),
			t_auto:
				sql<number>`sum(CASE WHEN ${today} AND ${o.delivery} = 'auto' THEN 1 ELSE 0 END)`.as(
					"t_auto",
				),
			t_stood:
				sql<number>`sum(CASE WHEN ${today} AND ${stood} THEN 1 ELSE 0 END)`.as(
					"t_stood",
				),
			t_corrected:
				sql<number>`sum(CASE WHEN ${today} AND ${corrected} THEN 1 ELSE 0 END)`.as(
					"t_corrected",
				),
			t_steered:
				sql<number>`sum(CASE WHEN ${today} AND ${steered} THEN 1 ELSE 0 END)`.as(
					"t_steered",
				),
			t_reply_seconds: sql<
				number | null
			>`avg(CASE WHEN ${today} THEN ${o.replySeconds} END)`.as(
				"t_reply_seconds",
			),
		})
		.from(o)
		.leftJoin(t, and(eq(t.id, o.drafterId), eq(t.organizationId, p.orgId)))
		.groupBy(o.drafterId, t.name, t.avatar)
		.orderBy(
			desc(sql`w_stood`),
			asc(sql`w_corrected`),
			desc(sql`w_answered`),
			asc(o.drafterId),
		)
		.limit(50);
	const score = (row: LeaderboardRow, at: "w" | "t"): ReplyDraftScore => {
		const seconds = row[`${at}_reply_seconds`];
		return {
			answered: Number(row[`${at}_answered`] ?? 0),
			autoSent: Number(row[`${at}_auto`] ?? 0),
			stood: Number(row[`${at}_stood`] ?? 0),
			corrected: Number(row[`${at}_corrected`] ?? 0),
			steered: Number(row[`${at}_steered`] ?? 0),
			avgReplySeconds:
				seconds === null ? null : Math.max(0, Math.round(Number(seconds))),
		};
	};
	return rows.map((row) => ({
		tediId: row.drafter_id,
		name: row.tedi_name ?? "Former tedi",
		avatar: row.tedi_avatar,
		week: score(row, "w"),
		today: score(row, "t"),
	}));
}
