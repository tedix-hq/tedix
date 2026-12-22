import type { SkillEntry, SkillUsageOutcome } from "../schema/cognitive";

/** Ledger successes required for active → proven. */
export const SKILL_PROVEN_MIN_SUCCESSES = 5;
/** Recent-event window inspected for unrecovered failures. */
export const SKILL_PROVEN_RECENT_WINDOW = 10;
/** Consecutive successes after a failure that mark it recovered. */
export const SKILL_FAILURE_RECOVERY_SUCCESSES = 2;
/** Consecutive failures that demote a skill one state. */
export const SKILL_DEMOTION_CONSECUTIVE_FAILURES = 3;

export interface SkillUsageSignals {
	/** Successful terminal workflow executions; direct reports are telemetry only. */
	verifiedSuccessCount: number;
	/** Newest first, capped at SKILL_PROVEN_RECENT_WINDOW. */
	recentOutcomes: SkillUsageOutcome[];
}

export type SkillLifecycleState = NonNullable<SkillEntry["lifecycleState"]>;

/**
 * Promotion ordering. `stale`/`archived` rank with `draft` so reviving one
 * upward re-enters through the same execution gates.
 */
export const LIFECYCLE_RANK: Record<SkillLifecycleState, number> = {
	archived: 0,
	stale: 0,
	draft: 0,
	active: 1,
	proven: 2,
	crystallized: 3,
};
