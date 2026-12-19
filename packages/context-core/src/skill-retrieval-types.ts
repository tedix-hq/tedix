/**
 * Compact projection of a `skill_entries` row sufficient for retrieval and
 * injection. `successCount`/`failureCount`/`lastUsedAt` are the ledger-rolled
 * rollups maintained by `recordSkillUsageEvent()` (packages/db/src/queries/
 * skill-usage.ts) — ledger-derived without a per-turn ledger read.
 */
export interface RetrievableSkill {
	id: string;
	slug?: string | null;
	title: string;
	summary?: string | null;
	description?: string | null;
	tags?: string[] | null;
	toolIds?: string[] | null;
	lifecycleState?: string | null;
	successCount?: number | null;
	failureCount?: number | null;
	lastUsedAt?: string | null;
	/** SKILL.md body (or a pre-trimmed excerpt) for the injected procedure excerpt. */
	content?: string | null;
	preconditions?: { notWhen?: string[] } | null;
}

export interface RetrievedSkillMatch {
	skill: RetrievableSkill;
	/** Unique significant-word overlap between the query and the skill. */
	overlap: number;
	/** Rank from the skill retrieval lifecycle priority table. */
	lifecyclePriority: number;
	/** Ledger success rate decayed by recency. */
	recencyWeightedSuccess: number;
	/** True when the operator explicitly named the skill with `/skill <slug>`. */
	referenced?: boolean;
}
