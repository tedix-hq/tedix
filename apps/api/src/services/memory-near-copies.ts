import { withoutEverydayWords } from "@tedix/db/queries/memory-graph/lexical-recall-terms";
import { jaccardSimilarity } from "@tedix/db/queries/work-title-similarity";

/**
 * How alike two memories are, from 0 to 1: half the share of telling words the
 * two texts have in common, half the share of the shorter opening paragraph's
 * words found in the other one. A rewording keeps the opening claim and varies
 * the details. Chosen on 26 Dec 2026 on the live candidates of 20 questions.
 */
const NEAR_COPY_SIMILARITY = 0.45;
/** Shorter texts differ in the one word that matters; merge only equal ones. */
const MIN_WORDS_FOR_NEAR_COPY = 8;
/** An opening this short is inside many others without saying the same. */
const MIN_WORDS_FOR_CONTAINMENT = 6;

const RECORD_ID =
	/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

function tellingWords(text: string): Set<string> {
	const words = withoutEverydayWords(
		text.replace(RECORD_ID, " ").match(/[\p{L}\p{N}]+/gu) ?? [],
	);
	// A four-letter prefix matches "silent" and "silence", "fails" and "failed".
	return new Set(words.map((word) => word.slice(0, 4)));
}

function signatureOf(text: string) {
	const normalized = text.normalize("NFKC").toLowerCase();
	return {
		words: tellingWords(normalized),
		opening: tellingWords(normalized.split("\n\n", 1)[0]!),
		ids: new Set(normalized.match(RECORD_ID) ?? []),
	};
}

type Signature = ReturnType<typeof signatureOf>;

function openingLikeness(a: Set<string>, b: Set<string>): number {
	const shorter = Math.min(a.size, b.size);
	return shorter < MIN_WORDS_FOR_CONTAINMENT
		? jaccardSimilarity(a, b)
		: a.intersection(b).size / shorter;
}

function isNearCopy(a: Signature, b: Signature): boolean {
	// Reports that each name records, none shared, are about different things.
	if (a.ids.size && b.ids.size && a.ids.isDisjointFrom(b.ids)) return false;
	const similarity = jaccardSimilarity(a.words, b.words);
	return Math.min(a.words.size, b.words.size) < MIN_WORDS_FOR_NEAR_COPY
		? similarity === 1
		: (similarity + openingLikeness(a.opening, b.opening)) / 2 >=
				NEAR_COPY_SIMILARITY;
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
		const signature = signatureOf(text(item));
		// Compared with shown results only, so likeness does not chain.
		if (!kept.some((shown) => isNearCopy(shown.signature, signature)))
			kept.push({ item, signature });
	}
	return kept.map((entry) => entry.item);
}
