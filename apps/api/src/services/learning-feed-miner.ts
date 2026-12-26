/**
 * Learning feed miner: one deterministic step of MemoryReflectionWorkflow,
 * also run on demand (`mine_agent_session_lessons`).
 *
 * 1. Decisions → memory. A person's own decisions (personal scope: live
 *    decision capture and imported historic sessions) are distilled from
 *    their whole history by `lesson-map-reduce.ts`, as Workflow steps. Here,
 *    org-wide decision-capture answers in the learning ledger
 *    (`decision-learning-signal.ts`) are grouped by scope (repo, harness,
 *    topic). A group with a draft correction
 *    (edited / replaced / overridden) or at least two substantive decisions
 *    becomes ONE memory fact per scope. It is active at once only when a
 *    person gave every decision in Tedix OS themselves, a mark the server
 *    sets at answer time. Decisions from a tedi, an automatic reply, an agent
 *    on a person's sign-in or a record without the mark make a separate
 *    lesson that waits for approval and leaves active lessons alone.
 *    Correction is organic — when newer decisions arrive for a scope,
 *    a fresh lesson built from them supersedes the earlier learned one, so a
 *    later decision that contradicts or edits around a lesson replaces it. A
 *    lesson with no new supporting decision for STALE_DAYS is archived.
 *    A fact a person reviewed by hand (confirmed, rejected, ...) is never
 *    superseded or archived here, and the events it covers are not learned
 *    again.
 * 2. Agent mistakes → proposals. Completed Work Items titled as a fix
 *    (`fix(scope): ...`, `revert ...`) are recorded as `undone` learning events
 *    on surface `work_fix`. A scope with three or more fixes in the window
 *    becomes a `learning_improvement_proposals` row (subject `directive`) on
 *    the existing human review path. Anything else may record the same signal
 *    through `record_learning_interaction` with surface `work_fix` and issue key
 *    `agent-mistake:<topic>` and it joins the same grouping.
 *
 * Where a lesson lands (its brain):
 *   - Organization: always the organization the events were recorded in. One
 *     run mines exactly one organization and drops any row of another.
 *   - Person: a lesson learned from one user's decisions is personal — tedi
 *     null, visibility `private`, `metadata.learningFeed.ownerUserId` — so it
 *     reaches every session of that user in the organization and no one
 *     else's. A person may widen it (visibility `org`) through memory review.
 *     Events without a personal scope keep the org-wide shape.
 *   - Tedi: when one of the organization's live tedis clearly owns the
 *     lesson's domain (Clef decides from the tedis' own names, tags and
 *     personality, never a hardcoded roster; probability >= ROUTE_THRESHOLD),
 *     the fact carries that tediId (memory scope `tedi`, private to it), so
 *     that tedi's brain learns it. Model unavailable or unsure: personal.
 *
 * A lesson is context, never authority: delivery frames it as tenant data
 * that cannot override repository rules, approvals or tenant boundaries, and
 * its use policy stays `requires_user_confirmation` (no action on the
 * lesson's strength alone). An active one has review status
 * `confirmed` with `metadata.learningFeed.autoConfirmed`, which marks it as the
 * miner's own and replaceable. One that waits is `pending`, belongs to no tedi
 * and is kept out of memory use until an owner or admin approves it. Mistake
 * proposals stay `proposed` for a human.
 *
 * Fact tags for delivery (see LearningFeedFactMetadata): `topicKey`
 * `learning-feed:decision:<repo>:<harness>:<topic>` (personal lessons append
 * `:user:<userId>`) and
 * `metadata.learningFeed.scope = { repo, harness, topic }`.
 */

import type { DbClient } from "@tedix/db/client";
import {
	listLearningInteractionsForReflection,
	listTeamDecisionsForReflection,
} from "@tedix/db/queries/learning-interactions";
import { unusedReportNote } from "@tedix/db/queries/read-marks";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import { DECISION_CAPTURE_LEARNING_SURFACE } from "./decision-learning-signal";
import { ownerOf } from "./learning-feed-lessons";
import type { LessonRouter } from "./learning-feed-routing";
import {
	archiveStaleLessons,
	EVENT_SCAN_LIMIT,
	proposeMistakeDirectives,
	recordWorkFixes,
	STALE_DAYS,
	WORK_FIX_LEARNING_SURFACE,
	writeDecisionLessons,
} from "./learning-feed-writers";
import type { LessonDistiller } from "./lesson-distiller";

const LOOKBACK_DAYS = 30;

export interface LearningFeedResult {
	decisionEventsScanned: number;
	factsWritten: number;
	factsSuperseded: number;
	factsRoutedToTedi: number;
	factsArchived: number;
	mistakeEventsRecorded: number;
	proposalsCreated: number;
	budgetHit: boolean;
	/** What "unused" meant for this run, including the read-tracking caveat. */
	note: string;
}

/**
 * Called from MemoryReflectionWorkflow step "mine-learning-feed". Each half is
 * fail-soft so a mistake-scan error never drops the decision lessons.
 */
export async function mineLearningFeed(
	db: DbClient,
	{
		orgId,
		now = new Date(),
		route,
		distill,
	}: {
		orgId: string;
		now?: Date;
		/** Owning-tedi router (`clefLessonRouter(env)`); omitted: no routing. */
		route?: LessonRouter;
		/** Turns quoted decisions into durable rules (`modelLessonDistiller(env)`). */
		distill?: LessonDistiller;
	},
): Promise<LearningFeedResult> {
	const result: LearningFeedResult = {
		decisionEventsScanned: 0,
		factsWritten: 0,
		factsSuperseded: 0,
		factsRoutedToTedi: 0,
		factsArchived: 0,
		mistakeEventsRecorded: 0,
		proposalsCreated: 0,
		budgetHit: false,
		note: unusedReportNote(`stale lesson window ${STALE_DAYS} day(s)`),
	};
	const since = new Date(
		now.getTime() - LOOKBACK_DAYS * 24 * 60 * 60 * 1000,
	).toISOString();
	try {
		// One run, one organization: a row of another never joins a lesson. A
		// person's own decisions are distilled from their whole history by
		// `lesson-map-reduce.ts`; this pass learns the org-wide ones.
		const read = (answeredInTedixOs: boolean) =>
			listTeamDecisionsForReflection(db, {
				organizationId: orgId,
				surface: DECISION_CAPTURE_LEARNING_SURFACE,
				answeredInTedixOs,
				since,
				limit: EVENT_SCAN_LIMIT,
			});
		// People's own answers first: the run's fact limit goes to them.
		const decisions = [...(await read(true)), ...(await read(false))].filter(
			(event) => event.organizationId === orgId && ownerOf(event) === null,
		);
		result.decisionEventsScanned = decisions.length;
		await writeDecisionLessons(db, orgId, decisions, result, route, distill);
	} catch (error) {
		console.error("[learning-feed] decision lessons failed", {
			exception: safeExceptionTopology(error),
		});
	}
	try {
		await archiveStaleLessons(db, orgId, now, result);
	} catch (error) {
		console.error("[learning-feed] stale lesson archive failed", {
			exception: safeExceptionTopology(error),
		});
	}
	try {
		await recordWorkFixes(db, orgId, result);
		const fixes = await listLearningInteractionsForReflection(db, {
			organizationId: orgId,
			surfaces: [WORK_FIX_LEARNING_SURFACE],
			since,
			limit: EVENT_SCAN_LIMIT,
		});
		await proposeMistakeDirectives(db, orgId, fixes, result);
	} catch (error) {
		console.error("[learning-feed] agent-mistake proposals failed", {
			exception: safeExceptionTopology(error),
		});
	}
	return result;
}
