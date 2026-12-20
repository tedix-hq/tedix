export const SKILL_SUMMARY_CACHE_TTL_MS = 5 * 60_000;

/**
 * SEP-2549 result-level freshness hint for skill resources. The hint mirrors
 * the summary cache's TTL and is private because skill content is org-scoped.
 */
export const SKILL_INDEX_CACHE_HINT = {
	ttlMs: SKILL_SUMMARY_CACHE_TTL_MS,
	cacheScope: "private",
} as const;

export interface CachedSkillSummary {
	id: string;
	title: string;
	slug?: string | null;
	summary?: string | null;
	toolIds?: string[] | null;
}

export function projectSkillSummary(
	skill: CachedSkillSummary & { description?: string | null },
): CachedSkillSummary {
	return {
		id: skill.id,
		title: skill.title,
		slug: skill.slug,
		summary: skill.summary ?? skill.description,
		toolIds: skill.toolIds,
	};
}

// One breaker per isolate bounds upstream waits across both summary and
// full-content reads. A success resets the breaker for all these callers.
const BREAKER_THRESHOLD = 3;
const BREAKER_COOLDOWN_MS = 30_000;

const skillSummaryBreaker = {
	consecutiveTimeouts: 0,
	openUntil: 0,
};

export function breakerIsOpen(): boolean {
	return Date.now() < skillSummaryBreaker.openUntil;
}

export function recordSkillSummaryFailure(): void {
	skillSummaryBreaker.consecutiveTimeouts += 1;
	if (skillSummaryBreaker.consecutiveTimeouts >= BREAKER_THRESHOLD) {
		skillSummaryBreaker.openUntil = Date.now() + BREAKER_COOLDOWN_MS;
	}
}

// Open after one failed batch so only one rebuild pays the full timeout.
export function recordSkillSummaryBatchFailure(): void {
	skillSummaryBreaker.consecutiveTimeouts = BREAKER_THRESHOLD;
	skillSummaryBreaker.openUntil = Date.now() + BREAKER_COOLDOWN_MS;
}

export function recordSkillSummarySuccess(): void {
	skillSummaryBreaker.consecutiveTimeouts = 0;
	skillSummaryBreaker.openUntil = 0;
}
