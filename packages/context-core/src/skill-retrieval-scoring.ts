import { SKILL_RETRIEVAL_RECENCY_HALF_LIFE_DAYS } from "./skill-retrieval-options.js";
import type { RetrievableSkill } from "./skill-retrieval-types.js";
import { significantWords } from "./text-utils.js";

/**
 * Success rate from the ledger-rolled counters, exponentially decayed by days
 * since `lastUsedAt` (half-life {@link SKILL_RETRIEVAL_RECENCY_HALF_LIFE_DAYS}).
 * A skill with no recorded usage — or no parseable last-use timestamp —
 * contributes 0: it has no execution evidence to rank on.
 */
export function recencyWeightedSuccessRate(
	skill: Pick<RetrievableSkill, "successCount" | "failureCount" | "lastUsedAt">,
	now: Date = new Date(),
): number {
	const successes = skill.successCount ?? 0;
	const failures = skill.failureCount ?? 0;
	const total = successes + failures;
	if (total <= 0) return 0;
	if (!skill.lastUsedAt) return 0;
	const lastUsed = Date.parse(skill.lastUsedAt);
	if (Number.isNaN(lastUsed)) return 0;
	const ageDays = Math.max(now.getTime() - lastUsed, 0) / 86_400_000;
	return (
		(successes / total) *
		2 ** (-ageDays / SKILL_RETRIEVAL_RECENCY_HALF_LIFE_DAYS)
	);
}

/** Unique significant words shared by the query and the skill's matchable text. */
export function skillWordOverlap(
	queryWords: ReadonlySet<string>,
	skill: RetrievableSkill,
): number {
	const text = [
		skill.title,
		skill.summary ?? "",
		skill.description ?? "",
		...(skill.tags ?? []),
		...(skill.toolIds ?? []),
	].join(" ");
	let overlap = 0;
	for (const word of new Set(significantWords(text))) {
		if (queryWords.has(word)) overlap++;
	}
	return overlap;
}
