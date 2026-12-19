/** Default top-K skills injected per turn. Memp: keep K small. */
export const SKILL_RETRIEVAL_DEFAULT_TOP_K = 2;
/** Hard ceiling on configurable K for prompt injection. */
export const SKILL_RETRIEVAL_MAX_TOP_K = 5;
/** Relevance floor: minimum unique significant-word overlap to inject at all. */
export const SKILL_RETRIEVAL_DEFAULT_MIN_OVERLAP = 2;
/** Minimum query length (chars) before selection runs (mirrors directives). */
export const SKILL_RETRIEVAL_MIN_QUERY_LEN = 10;
/** Half-life (days) for the recency weight on the success-rate signal. */
export const SKILL_RETRIEVAL_RECENCY_HALF_LIFE_DAYS = 14;
/** Per-skill token cap for the injected procedure excerpt. */
export const SKILL_RETRIEVAL_MAX_SKILL_TOKENS = 320;
/** Whole-block token cap — trailing matches are dropped past this budget. */
export const SKILL_RETRIEVAL_MAX_BLOCK_TOKENS = 800;

/**
 * Lifecycle states eligible for act-time injection, by rank. Anything absent
 * (draft, stale, archived, unknown/null) is NEVER retrieved: only states that
 * passed the execute-to-promote gate carry enough evidence to steer a turn.
 * A frozen null-prototype map keeps inherited property names out of the allowlist.
 */
export const SKILL_RETRIEVAL_LIFECYCLE_PRIORITY: Readonly<
	Record<string, number>
> = Object.freeze(
	Object.assign(Object.create(null) as Record<string, number>, {
		crystallized: 3,
		proven: 2,
		active: 1,
	}),
);

export function finiteFloorOrDefault(
	value: number | undefined,
	fallback: number,
): number {
	return value !== undefined && Number.isFinite(value)
		? Math.floor(value)
		: fallback;
}
