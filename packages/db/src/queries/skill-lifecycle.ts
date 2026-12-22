import type { DbClient } from "../client";
import type { SkillEntry } from "../schema/cognitive";
import { loadSkillUsageSignals } from "./skill-failure-signals";
import {
	assertSkillLifecycleEvidence,
	type AssertSkillLifecycleTransitionOptions,
	requiresSkillLifecycleEvidence,
} from "./skill-lifecycle-rules";
import type { SkillLifecycleState } from "./skill-lifecycle-types";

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
