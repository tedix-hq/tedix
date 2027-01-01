import type { RoutingPolicy } from "../schemas/runner-routing";

type PacingCurvePolicy = Pick<
	RoutingPolicy,
	"paceLeadPercent" | "paceTaperHours" | "temporaryPaceLead"
>;

export const WEEK_HOURS = 168;
export const DEFAULT_TAPER_HOURS = 30;

/** Weekly allowances kept in reserve unless the policy sets its own share. */
export const defaultPaceReservePercent: Readonly<Record<string, number>> = {
	codex: 15,
	"claude-code": 15,
	claudeAgent: 15,
};

/** The starting reserve before tapering, using the latest personal usage estimate. */
export function startingPaceReserve(
	id: string,
	configured: number | undefined,
	interactivePercent: number | undefined,
	personalUse?: RoutingPolicy["personalUse"],
) {
	const baseline = configured ?? defaultPaceReservePercent[id] ?? 0;
	const least = personalUse?.minReservePercent ?? 10;
	const most = personalUse?.maxReservePercent ?? 15;
	return baseline > 0 && interactivePercent !== undefined
		? Math.max(
				configured ?? 0,
				Math.min(most, Math.max(least, interactivePercent)),
			)
		: baseline;
}

/** The reserve in points: whole until the taper starts, then down to the near-limit floor at reset. */
export function reserveNow(
	policy: PacingCurvePolicy,
	reserve: number,
	floor: number,
	hoursLeft: number,
) {
	const taperHours = policy.paceTaperHours ?? DEFAULT_TAPER_HOURS;
	return reserve > floor && taperHours > 0
		? floor + (reserve - floor) * Math.min(1, hoursLeft / taperHours)
		: Math.max(reserve, floor);
}

/** The pace line: the most of a weekly window that may be used by now. */
export function paceLine(
	policy: PacingCurvePolicy,
	id: string,
	reservePercent: number,
	hoursLeft: number,
	now: number,
) {
	const usable = 100 - reservePercent;
	const elapsed = Math.max(0, 1 - hoursLeft / WEEK_HOURS);
	const temporary = policy.temporaryPaceLead;
	const extra =
		temporary &&
		now < Date.parse(temporary.endsAt) &&
		(!temporary.plans || temporary.plans.includes(id))
			? temporary.extraPercent
			: 0;
	return Math.min(
		usable,
		usable * elapsed + (policy.paceLeadPercent ?? 10) + extra,
	);
}
