import { laneRequestHarness } from "@tedix/api-contract/utils/lane-runner-asker";
import { absoluteDate, absoluteTime } from "@/lib/time";

export const deadlineLabel = (deadline: string) =>
	/^\d{4}-\d{2}-\d{2}$/.test(deadline)
		? absoluteDate(deadline)
		: absoluteTime(deadline);

/**
 * The coding tool whose mark a runner's question shows. A tedi runner has no
 * such mark: its card shows the asker's own avatar and name.
 */
export function codingToolMark(metadata: unknown) {
	const runner = laneRequestHarness(metadata);
	return runner === "tedi" ? undefined : runner;
}
