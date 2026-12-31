import type { LaneDispatchPlan } from "@tedix/api-contract/schemas/work-execution";
import { isRecord } from "@tedix/api-contract/utils/is-record";

/** The parts of a dispatch plan that outlive a cancel: where and what runs it. */
export function reopenedPins(plan: unknown) {
	return isRecord(plan)
		? Object.fromEntries(
				["repository", "executor", "model"]
					.filter((key) => plan[key])
					.map((key) => [key, plan[key]]),
			)
		: {};
}

export function reopenedPlan(
	prior: unknown,
	next: LaneDispatchPlan,
): LaneDispatchPlan {
	return { ...reopenedPins(prior), ...next };
}
