import {
	finiteFloorOrDefault,
	SKILL_RETRIEVAL_DEFAULT_MIN_OVERLAP,
	SKILL_RETRIEVAL_DEFAULT_TOP_K,
	SKILL_RETRIEVAL_LIFECYCLE_PRIORITY,
	SKILL_RETRIEVAL_MAX_TOP_K,
	SKILL_RETRIEVAL_MIN_QUERY_LEN,
} from "./skill-retrieval-options.js";
import {
	recencyWeightedSuccessRate,
	skillWordOverlap,
} from "./skill-retrieval-scoring.js";
import type {
	RetrievableSkill,
	RetrievedSkillMatch,
} from "./skill-retrieval-types.js";
import { significantWords } from "./text-utils.js";

export interface SelectRetrievedSkillsOptions {
	/** Top-K to return, subject to the selector's cap. 0 disables. */
	topK?: number;
	/** Relevance floor; clamped to ≥ 1. */
	minOverlap?: number;
	/** Injectable "now" for deterministic recency weighting. */
	now?: Date;
}

/**
 * Rank eligible skills by significant-word overlap, lifecycle priority, and
 * recency-weighted success. Return up to 40 candidates for further ranking.
 */
export function selectRetrievedSkillCandidates(
	skills: readonly RetrievableSkill[],
	query: string,
	options?: SelectRetrievedSkillsOptions,
): RetrievedSkillMatch[] {
	const topK = Math.min(
		Math.max(finiteFloorOrDefault(options?.topK, 40), 0),
		40,
	);
	if (topK === 0) return [];
	if (!query || query.length < SKILL_RETRIEVAL_MIN_QUERY_LEN) return [];
	if (skills.length === 0) return [];
	const minOverlap = Math.max(
		finiteFloorOrDefault(
			options?.minOverlap,
			SKILL_RETRIEVAL_DEFAULT_MIN_OVERLAP,
		),
		1,
	);
	const now = options?.now ?? new Date();

	const queryWords = new Set(significantWords(query));
	if (queryWords.size === 0) return [];

	const matches: RetrievedSkillMatch[] = [];
	for (const skill of skills) {
		const lifecyclePriority =
			SKILL_RETRIEVAL_LIFECYCLE_PRIORITY[skill.lifecycleState ?? ""];
		if (lifecyclePriority === undefined) continue;
		const overlap = skillWordOverlap(queryWords, skill);
		if (overlap < minOverlap) continue;
		matches.push({
			skill,
			overlap,
			lifecyclePriority,
			recencyWeightedSuccess: recencyWeightedSuccessRate(skill, now),
		});
	}

	matches.sort(
		(a, b) =>
			b.overlap - a.overlap ||
			b.lifecyclePriority - a.lifecyclePriority ||
			b.recencyWeightedSuccess - a.recencyWeightedSuccess ||
			(a.skill.slug ?? a.skill.id).localeCompare(b.skill.slug ?? b.skill.id),
	);
	return matches.slice(0, topK);
}

/** Select relevance matches under the smaller prompt-injection cap. */
export function selectRetrievedSkills(
	skills: readonly RetrievableSkill[],
	query: string,
	options?: SelectRetrievedSkillsOptions,
): RetrievedSkillMatch[] {
	const topK = Math.min(
		Math.max(
			finiteFloorOrDefault(options?.topK, SKILL_RETRIEVAL_DEFAULT_TOP_K),
			0,
		),
		SKILL_RETRIEVAL_MAX_TOP_K,
	);
	return selectRetrievedSkillCandidates(skills, query, { ...options, topK });
}

export interface SelectSkillsForTurnOptions extends SelectRetrievedSkillsOptions {
	/** Slugs or IDs named by the operator, exempt from the relevance and query-length gates. */
	referencedSlugs?: readonly string[];
}

export interface SkillsForTurnSelection {
	/** Referenced skills first (in the order named), then relevance matches. */
	matches: RetrievedSkillMatch[];
	/** References the caller should surface because they could not be injected. */
	unresolvedReferences: string[];
}

/**
 * Select explicitly referenced skills first, then fill remaining prompt slots
 * by relevance. References still have to pass the same lifecycle and count
 * limits; report any that cannot be injected.
 */
export function selectSkillsForTurn(
	skills: readonly RetrievableSkill[],
	query: string,
	options?: SelectSkillsForTurnOptions,
): SkillsForTurnSelection {
	const topK = Math.min(
		Math.max(
			finiteFloorOrDefault(options?.topK, SKILL_RETRIEVAL_DEFAULT_TOP_K),
			0,
		),
		SKILL_RETRIEVAL_MAX_TOP_K,
	);
	const referencedSlugs = options?.referencedSlugs ?? [];
	if (referencedSlugs.length === 0) {
		return {
			matches: selectRetrievedSkills(skills, query, options),
			unresolvedReferences: [],
		};
	}
	const now = options?.now ?? new Date();
	const queryWords = new Set(significantWords(query));

	const matches: RetrievedSkillMatch[] = [];
	const unresolvedReferences: string[] = [];
	const taken = new Set<string>();
	for (const slug of referencedSlugs) {
		const skill = skills.find((row) => row.slug === slug || row.id === slug);
		const lifecyclePriority =
			skill === undefined
				? undefined
				: SKILL_RETRIEVAL_LIFECYCLE_PRIORITY[skill.lifecycleState ?? ""];
		if (skill === undefined || lifecyclePriority === undefined) {
			if (!unresolvedReferences.includes(slug)) unresolvedReferences.push(slug);
			continue;
		}
		if (taken.has(skill.id)) continue;
		taken.add(skill.id);
		// Tell the operator when naming more skills than the prompt can include.
		if (matches.length >= topK) {
			if (!unresolvedReferences.includes(slug)) unresolvedReferences.push(slug);
			continue;
		}
		matches.push({
			skill,
			overlap: skillWordOverlap(queryWords, skill),
			lifecyclePriority,
			recencyWeightedSuccess: recencyWeightedSuccessRate(skill, now),
			referenced: true,
		});
	}

	const remaining = topK - matches.length;
	if (remaining > 0) {
		for (const match of selectRetrievedSkills(
			skills.filter((skill) => !taken.has(skill.id)),
			query,
			{ ...options, topK: remaining },
		)) {
			matches.push(match);
		}
	}
	return { matches, unresolvedReferences };
}
