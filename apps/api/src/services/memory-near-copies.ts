import { withoutEverydayWords } from "@tedix/db/queries/memory-graph/lexical-recall-terms";
import { jaccardSimilarity } from "@tedix/db/queries/work-title-similarity";

/**
 * Share of telling words two memories have in common (of all their words) from
 * which they read as one instruction worded again. Chosen on 26 Dec 2026 from
 * the live candidates of 20 questions: rewordings scored mostly 0.27-0.65,
 * different memories on one subject mostly below 0.25.
 */
const NEAR_COPY_SIMILARITY = 0.27;
/** Shorter texts differ in the one word that matters; merge only equal ones. */
const MIN_WORDS_FOR_NEAR_COPY = 8;

const RECORD_ID =
	/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

function wordsAndIds(text: string) {
	const normalized = text.normalize("NFKC").toLowerCase();
	const words = withoutEverydayWords(
		normalized.replace(RECORD_ID, " ").match(/[\p{L}\p{N}]+/gu) ?? [],
	);
	return {
		// A six-letter prefix matches "deploy", "deploys" and "deployed".
		words: new Set(words.map((word) => word.slice(0, 6))),
		ids: new Set(normalized.match(RECORD_ID) ?? []),
	};
}

type Signature = ReturnType<typeof wordsAndIds>;

function isNearCopy(a: Signature, b: Signature): boolean {
	// Reports that each name records, none shared, are about different things.
	if (a.ids.size && b.ids.size && a.ids.isDisjointFrom(b.ids)) return false;
	const similarity = jaccardSimilarity(a.words, b.words);
	return Math.min(a.words.size, b.words.size) < MIN_WORDS_FOR_NEAR_COPY
		? similarity === 1
		: similarity >= NEAR_COPY_SIMILARITY;
}

/**
 * The first `limit` results that are not near-identical to a higher ranked
 * one. Only the returned list changes: nothing is written, and a left-out copy
 * is not counted or named. Pass only results the asker may read, so a memory
 * they may not read can neither show nor hide another.
 */
export function withoutNearCopies<T>(
	ranked: T[],
	text: (item: T) => string,
	limit: number,
): T[] {
	const kept: Array<{ item: T; signature: Signature }> = [];
	for (const item of ranked) {
		if (kept.length >= limit) break;
		const signature = wordsAndIds(text(item));
		// Compared with shown results only, so likeness does not chain.
		if (!kept.some((shown) => isNearCopy(shown.signature, signature)))
			kept.push({ item, signature });
	}
	return kept.map((entry) => entry.item);
}
