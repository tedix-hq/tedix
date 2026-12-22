import { and, asc, isNotNull } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { noteWorkItemChange } from "../../core-store/work-change";
import type { DbQueryClient } from "../../query-client";
import { workItems as d1WorkItems } from "../../schema/work-items";
import {
	askLaneFailureDecision,
	closeStaleLaneFailureDecisions,
	rerouteAfterFailureLimit,
} from "./lane-failure-recovery";
import {
	releaseFailedResultHolds,
	releaseOrphanedPlanHolds,
	releaseReasonlessPlanHolds,
} from "./lane-plan-hold-recovery";
import {
	buildReleaseGrantedCheckVerdictHold,
	grantedCheckVerdictHold,
} from "./lane-verdict-hold-grants";

const PER_TICK = 25;

/**
 * Lane Work that reached its failure limit or sits behind a plan hold nobody
 * explained must not wait for a hand edit.
 *
 * - Low and medium risk Work that used up its task failures gets one more run
 *   on this Work version. The runner's routing model (Clef) picks the route for
 *   that run and writes its reason on the Work.
 * - If Work remains at its failure limit, its human owner gets a retry decision.
 * - A dispatch-plan hold with no reason and no activity for 24 hours is
 *   released.
 * - A dispatch-plan hold with no reason whose coordinator session has ended,
 *   or has not heartbeated for 24 hours, is released. Holds of a coordinator
 *   that is still reporting stay.
 */
export async function recoverStuckLaneWork(
	db: DbQueryClient,
	now: string,
	limit = PER_TICK,
) {
	const rerouted = await rerouteAfterFailureLimit(db, now, limit);
	await closeStaleLaneFailureDecisions(db, now, limit);
	const asked = await askLaneFailureDecision(db, now, limit);
	const released =
		(await releaseOrphanedPlanHolds(db, now, limit)) +
		(await releaseReasonlessPlanHolds(db, now, limit)) +
		(await releaseFailedResultHolds(db, now, limit));
	const checksReleased = await releasePreviouslyGrantedChecks(db, now, limit);
	return {
		laneRerouted: rerouted,
		laneFailureQuestions: asked,
		lanePlanHoldsReleased: released,
		laneCheckHoldsReleased: checksReleased,
	};
}

// Recover grants written before grantLaneAttempt released the Check itself.
async function releasePreviouslyGrantedChecks(
	db: DbQueryClient,
	now: string,
	limit: number,
) {
	const items = coreTable(db, d1WorkItems);
	const rows = await db
		.select({ orgId: items.orgId, id: items.id })
		.from(items)
		// Generated Checks always have a deadline. Use its index to skip
		// Work without one and visit the oldest Checks first.
		.where(and(isNotNull(items.deadline), grantedCheckVerdictHold(db)))
		.orderBy(asc(items.deadline), asc(items.id))
		.limit(limit);
	let released = 0;
	for (const row of rows) {
		const [check] = await buildReleaseGrantedCheckVerdictHold(
			db,
			row.orgId,
			row.id,
			now,
		);
		if (!check) continue;
		noteWorkItemChange(row.orgId, row.id);
		released++;
	}
	return released;
}
