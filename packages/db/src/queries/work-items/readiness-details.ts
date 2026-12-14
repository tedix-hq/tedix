import type { WorkItem } from "../../schema/work-items";
import type { WorkItemReadinessResult } from "./readiness";
import type { ReadinessFacts } from "./readiness-evaluate";

/**
 * The Work's start date while it is still ahead: no runner is handed the Work
 * before it. A person, or an agent that found it has to wait for a date, sets it.
 */
export function workNotBefore(
	item: Pick<WorkItem, "startAt">,
	now: string,
): string | undefined {
	return item.startAt && Date.parse(item.startAt) > Date.parse(now)
		? item.startAt
		: undefined;
}

export function notBeforeDetail(startAt: string) {
	return `Waits for its start date, ${startAt}. No runner starts it earlier; clear or change the start date to start it sooner.`;
}

/**
 * Why a held Work stays off the runner's dispatch list, in one line. The
 * dispatch column is the same fact `dispatchReadyOnly` and the lane-ready
 * index read, so a held item can never also report `ready`: it answers with
 * the recorded hold reason, the review wait that parked it, or the bare hold
 * otherwise.
 */
export function workHeldDispatchDetail(
	item: Pick<WorkItem, "metadata">,
	reviewWait?: string,
): string {
	if (reviewWait) return reviewWait;
	const plan = item.metadata?.laneDispatch;
	const reason =
		plan && typeof plan === "object" && !Array.isArray(plan)
			? (plan as { reason?: unknown }).reason
			: undefined;
	if (typeof reason === "string" && reason) return reason;
	return "A dispatch plan holds this Work; its coordinator or a new dispatch plan releases it.";
}

/**
 * One line for Work moved to another route on this revision: the route the
 * routing model picked and why.
 */
export function reroutedDetail(item: Pick<WorkItem, "metadata" | "version">) {
	const move = item.metadata?.idleReassignment;
	const pick =
		move && typeof move === "object" && !Array.isArray(move)
			? (move as { version?: unknown; routingPick?: unknown })
			: undefined;
	if (pick?.version !== item.version) return;
	const route = pick.routingPick as
		| {
				executor?: string;
				model?: string | null;
				reason?: string;
				decider?: string;
		  }
		| undefined;
	if (!route?.executor) return;
	return `Re-routed: ${route.decider ?? "Clef"} picked ${route.executor}${route.model ? ` on ${route.model}` : ""}${route.reason ? `: ${route.reason}` : ""}`;
}

const LANE_RESULT_HOLD = "Runners do not start it again: ";

/**
 * Why the runner list (`dispatchReadyOnly`) leaves out lane Work that
 * admission alone would still admit: a landed result nothing has confirmed or
 * sent back, or a settled result on this Work version. Readiness reports the
 * same hold so it never says `ready` for Work no runner is offered.
 */
export function laneResultHold(facts: ReadinessFacts): string | undefined {
	const { item } = facts;
	const listed =
		item.dispatchState !== null || (!item.executorType && !item.executorId);
	if (!listed || item.handedInAt) return;
	if (facts.unverifiedLandingAttemptId)
		return `${LANE_RESULT_HOLD}Attempt ${facts.unverifiedLandingAttemptId} landed its result on main, nothing has confirmed it, and no Check is open. Its owner decides: complete the Work if the landed result holds, revise or re-dispatch it (or grant an Attempt) to request another run, or cancel it.`;
	if (facts.settledResult)
		return `${LANE_RESULT_HOLD}this Work version already has a settled result. Close the Work or revise it to request another run.`;
}

/** Readiness that names a runner-list hold the admission preview cannot see. */
export function hasLaneResultHold(readiness: WorkItemReadinessResult) {
	return readiness.reasons.some(
		(reason) =>
			reason.code === "evaluation_required" &&
			reason.detail.startsWith(LANE_RESULT_HOLD),
	);
}
