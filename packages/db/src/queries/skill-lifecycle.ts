import type { DbClient } from "../client";
import type { SkillEntry } from "../schema/cognitive";
import { loadSkillUsageSignals } from "./skill-failure-signals";
import {
	assertForcedSkillPromotionAuthority,
	assertInitialSkillLifecycleState,
	assertSkillLifecycleEvidence,
	type AssertForcedSkillPromotionAuthorityOptions,
	type AssertSkillLifecycleTransitionOptions,
	clampLifecycleToTediForceCeiling,
	exceedsTediForcePromotionCeiling,
	type ForcedSkillPromotionAuthority,
	LIFECYCLE_RANK,
	nextSkillLifecycleState,
	requiresSkillLifecycleEvidence,
	SKILL_DEMOTION_CONSECUTIVE_FAILURES,
	SKILL_PROVEN_MIN_SUCCESSES,
	type SkillLifecycleAdvance,
	type SkillLifecycleAdvanceInput,
	type SkillLifecycleState,
	SkillLifecycleTransitionError,
} from "./skill-lifecycle-rules";

export {
	assertForcedSkillPromotionAuthority,
	assertInitialSkillLifecycleState,
	type AssertForcedSkillPromotionAuthorityOptions,
	type AssertSkillLifecycleTransitionOptions,
	clampLifecycleToTediForceCeiling,
	exceedsTediForcePromotionCeiling,
	type ForcedSkillPromotionAuthority,
	LIFECYCLE_RANK,
	nextSkillLifecycleState,
	SKILL_DEMOTION_CONSECUTIVE_FAILURES,
	SKILL_PROVEN_MIN_SUCCESSES,
	type SkillLifecycleAdvance,
	type SkillLifecycleAdvanceInput,
	type SkillLifecycleState,
	SkillLifecycleTransitionError,
};

/** Gate lifecycle writes using verified usage events when the transition requires them. */
export async function assertSkillLifecycleTransition(
	db: DbClient,
	entry: Pick<SkillEntry, "id" | "organizationId" | "lifecycleState" | "files">,
	target: SkillLifecycleState,
	options?: AssertSkillLifecycleTransitionOptions,
): Promise<void> {
	if (!requiresSkillLifecycleEvidence(entry, target, options)) return;

	const signals = await loadSkillUsageSignals(
		db,
		entry.organizationId,
		entry.id,
	);
	assertSkillLifecycleEvidence(entry, target, signals);
}
