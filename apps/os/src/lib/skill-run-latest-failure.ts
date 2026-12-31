import type { SkillRunSummary } from "@tedix/api-contract/schemas/skill-run-schemas";
import { hasActiveSkillRun } from "@/lib/skill-runs-search";

export type LatestSkillFailure = {
	/** The newest failed run. */
	run: SkillRunSummary;
	/** Failed runs in a row, counting back from the newest finished one. */
	streak: number;
	/** Every run that was read failed, so the streak may be longer. */
	streakMayBeLonger: boolean;
	/** A newer run has started and may settle it. */
	retrying: boolean;
};

/**
 * The failure a skill is in now: its newest finished run failed. Tests,
 * skipped and canceled runs say nothing about whether the skill works, so
 * they neither start nor end a streak. `runs` is newest first.
 */
export function latestSkillFailure(
	runs: readonly SkillRunSummary[],
	pageSize: number,
): LatestSkillFailure | null {
	const real = runs.filter((run) => run.trigger !== "test");
	const finished = real.filter(
		(run) => run.status === "completed" || run.status === "failed",
	);
	const run = finished[0];
	if (run?.status !== "failed") return null;
	const recovered = finished.findIndex((entry) => entry.status !== "failed");
	return {
		run,
		streak: recovered === -1 ? finished.length : recovered,
		streakMayBeLonger: recovered === -1 && runs.length >= pageSize,
		retrying: hasActiveSkillRun(real.slice(0, real.indexOf(run))),
	};
}
