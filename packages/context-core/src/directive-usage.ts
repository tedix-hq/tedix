/** Select directives for a turn and update them from runtime feedback. */

import type { CompiledDirective } from "./compiler.js";
import { tokenizeWords } from "./text-utils.js";

/**
 * Invalidate directives by category (and optionally strength).
 *
 * Used for negative feedback — when failure rationale lands in a category
 * with an ALWAYS directive, that directive should be reconsidered.
 */
export function invalidateByCategory(
	directives: CompiledDirective[],
	category: string,
	strength?: CompiledDirective["strength"],
): { invalidated: CompiledDirective[]; remaining: CompiledDirective[] } {
	const invalidated: CompiledDirective[] = [];
	const remaining: CompiledDirective[] = [];

	for (const d of directives) {
		const matchesCategory = d.category === category;
		const matchesStrength = strength === undefined || d.strength === strength;

		if (matchesCategory && matchesStrength) {
			invalidated.push(d);
		} else {
			remaining.push(d);
		}
	}

	return { invalidated, remaining };
}

/**
 * Mark a directive as recently matched by setting lastMatchedAt to now.
 */
export function markDirectiveMatched(
	directives: CompiledDirective[],
	index: number,
	now: string = new Date().toISOString(),
): void {
	if (index >= 0 && index < directives.length) {
		directives[index]!.lastMatchedAt = now;
	}
}

/*
 * Keyword overlap is a weak proxy for influence. It nudges confidence over
 * many turns without removing a directive after a noisy response.
 * Negative-feedback removal is handled by invalidateByCategory.
 */

/** Influence overlap (>= this fraction of directive words echoed) ⇒ "influenced". */
export const DIRECTIVE_INFLUENCE_MIN_RATIO = 0.34;
/** Confidence step toward 1 on influence / toward 0 on injected-but-unused. */
export const DIRECTIVE_INFLUENCE_STEP = 0.08;

/**
 * Heuristic influence ratio of a directive over a response: the fraction of the
 * directive's significant words that also appear in the response text.
 *
 * Pure + cheap (two `significantWords` Sets, one loop). Returns 0 when the
 * directive has no significant words or the response is empty — i.e. "no
 * evidence of influence", which the caller treats as injected-but-unused.
 */
export function directiveInfluenceRatio(
	directiveText: string,
	responseText: string,
): number {
	const directiveWords = significantWords(directiveText);
	if (directiveWords.size === 0) return 0;
	const responseWords = significantWords(responseText);
	if (responseWords.size === 0) return 0;
	let overlap = 0;
	for (const w of directiveWords) {
		if (responseWords.has(w)) overlap++;
	}
	return overlap / directiveWords.size;
}

/**
 * Decide whether an injected directive influenced the response, using
 * {@link directiveInfluenceRatio} against {@link DIRECTIVE_INFLUENCE_MIN_RATIO}.
 */
export function directiveInfluenced(
	directiveText: string,
	responseText: string,
): boolean {
	return (
		directiveInfluenceRatio(directiveText, responseText) >=
		DIRECTIVE_INFLUENCE_MIN_RATIO
	);
}

/**
 * Nudge a directive's `successRate` (its calibrated confidence) based on a
 * post-turn influence signal. Mutates `directives[index]` in place.
 *
 * - influenced ⇒ move `successRate` toward 1 by {@link DIRECTIVE_INFLUENCE_STEP}
 * - injected-but-unused ⇒ move toward 0 by the same step
 *
 * This is an exponential-moving-average style update (a small fraction of the
 * remaining distance to the target), so a single noisy turn never flips a
 * directive, but a sustained signal drifts confidence the right way. The result
 * is clamped to [0, 1]. `evidenceCount`, provenance, and `rationaleIds` are left
 * untouched — those are owned by the compiler; this only recalibrates
 * confidence without rewriting the fact.
 *
 * Returns the new `successRate` (or the unchanged value when index is invalid).
 */
export function recordDirectiveInfluence(
	directives: CompiledDirective[],
	index: number,
	influenced: boolean,
	step: number = DIRECTIVE_INFLUENCE_STEP,
): number {
	if (index < 0 || index >= directives.length) return 0;
	const d = directives[index]!;
	const prev = Number.isFinite(d.successRate) ? d.successRate : 0;
	const clampedPrev = prev < 0 ? 0 : prev > 1 ? 1 : prev;
	const target = influenced ? 1 : 0;
	const next = clampedPrev + (target - clampedPrev) * step;
	const clamped = next < 0 ? 0 : next > 1 ? 1 : next;
	d.successRate = clamped;
	return clamped;
}

/** A directive selected for a given turn, with its index in the source array. */
export interface DirectiveMatch {
	directive: CompiledDirective;
	index: number;
	/** Number of overlapping significant words between query and directive. */
	overlap: number;
}

/** Minimum significant-word length to count toward overlap. */
export const DIRECTIVE_MATCH_MIN_WORD_LEN = 3;
/** Minimum word overlap for a directive to be selected. */
export const DIRECTIVE_MATCH_MIN_OVERLAP = 3;
/** Minimum supporting evidence for a directive to be selected. */
export const DIRECTIVE_MATCH_MIN_EVIDENCE = 3;
/** Minimum query length (chars) before selection runs at all. */
export const DIRECTIVE_MATCH_MIN_QUERY_LEN = 10;

/**
 * Tokenize text into a set of lowercase significant words (length > minLen).
 *
 * Deliberately a DIFFERENT preset of the shared tokenizer than text-utils'
 * `significantWords`: whitespace split only (so `memory_search` stays one
 * token) and NO stop-word filtering. The influence/match thresholds above are
 * tuned to these semantics — do not swap in the alphanumeric preset.
 */
function significantWords(
	text: string,
	minLen = DIRECTIVE_MATCH_MIN_WORD_LEN,
): Set<string> {
	return new Set(
		tokenizeWords(text, { minLength: minLen, split: "whitespace" }),
	);
}

/**
 * Selectively match compiled directives against the current turn's text.
 *
 * Instead of injecting ALL directives broadly, only inject those whose wording
 * overlaps the query and that carry enough evidence.
 *
 * Selection rule (per directive):
 *   - query must be at least {@link DIRECTIVE_MATCH_MIN_QUERY_LEN} chars
 *   - count overlap between the directive's significant words and the query's
 *   - select when overlap >= {@link DIRECTIVE_MATCH_MIN_OVERLAP}
 *       AND evidenceCount >= {@link DIRECTIVE_MATCH_MIN_EVIDENCE}
 *
 * Pure: does not mutate `directives`. Caller marks matches + records usage.
 *
 * @param directives compiled directive cache
 * @param query the current turn's user text (optionally plus recent context)
 */
export function selectMatchingDirectives(
	directives: CompiledDirective[],
	query: string,
): DirectiveMatch[] {
	if (!query || query.length < DIRECTIVE_MATCH_MIN_QUERY_LEN) return [];
	if (directives.length === 0) return [];

	const queryWords = significantWords(query);
	if (queryWords.size === 0) return [];

	const matched: DirectiveMatch[] = [];
	for (let i = 0; i < directives.length; i++) {
		const d = directives[i]!;
		if (d.evidenceCount < DIRECTIVE_MATCH_MIN_EVIDENCE) continue;

		const directiveWords = significantWords(d.directive);
		let overlap = 0;
		for (const w of directiveWords) {
			if (queryWords.has(w)) overlap++;
		}
		if (overlap >= DIRECTIVE_MATCH_MIN_OVERLAP) {
			matched.push({ directive: d, index: i, overlap });
		}
	}
	return matched;
}

/**
 * Serialize ONLY the selected directives into a compact, turn-scoped addendum.
 *
 * Renders the per-turn "Active Directives" boost used by the Agent runtime
 * prompt assembler.
 * Returns "" when nothing matched, so the prompt is unchanged.
 */
export function serializeMatchedDirectives(matches: DirectiveMatch[]): string {
	if (matches.length === 0) return "";
	const lines = matches.map(({ directive: d }) => {
		const prefix =
			d.strength === "always"
				? "ALWAYS"
				: d.strength === "never"
					? "NEVER"
					: "PREFER";
		return `- [${prefix}, ${d.evidenceCount} evidence]: ${d.directive}`;
	});
	return `## Active Directives (matched ${matches.length} of compiled patterns)\n\n${lines.join("\n")}`;
}
