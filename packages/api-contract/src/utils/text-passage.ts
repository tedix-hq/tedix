import type { OsRichTextNode } from "../schemas/os-output-document";
import type { TextPassage } from "../schemas/os-output-comments";

/** How much of the text around a passage is kept to find it again. */
export const PASSAGE_CONTEXT = 200;
/** Longest passage a comment can be about. */
export const PASSAGE_MAX = 5_000;

/** Stands for anything in a line that is not text, such as a line break. */
const OBJECT = "\uFFFC";
const TEXTBLOCKS = new Set([
	"paragraph",
	"heading",
	"codeBlock",
	"detailsSummary",
]);

/**
 * The text of a document, one line per block of text. The editor numbers its
 * text the same way, so a place in one is the same place in the other.
 */
export function passageTextOf(node: OsRichTextNode): string {
	const lines: string[] = [];
	const visit = (item: OsRichTextNode) => {
		if (TEXTBLOCKS.has(item.type))
			lines.push(
				(item.content ?? []).map((child) => child.text ?? OBJECT).join(""),
			);
		else item.content?.forEach(visit);
	};
	visit(node);
	return lines.join("\n");
}

export function passageAt(text: string, from: number, to: number): TextPassage {
	return {
		text: text.slice(from, to),
		before: text.slice(Math.max(0, from - PASSAGE_CONTEXT), from),
		after: text.slice(to, to + PASSAGE_CONTEXT),
		start: from,
	};
}

type Range = { from: number; to: number };

function sharedEnd(a: string, b: string): number {
	let size = 0;
	while (
		size < a.length &&
		size < b.length &&
		a[a.length - 1 - size] === b[b.length - 1 - size]
	)
		size++;
	return size;
}

function sharedStart(a: string, b: string): number {
	let size = 0;
	while (size < a.length && size < b.length && a[size] === b[size]) size++;
	return size;
}

function occurrences(text: string, part: string): number[] {
	const found: number[] = [];
	if (!part) return found;
	for (
		let at = text.indexOf(part);
		at >= 0 && found.length < 500;
		at = text.indexOf(part, at + 1)
	)
		found.push(at);
	return found;
}

/** The same words in the same order, wherever they are now. */
function unchanged(text: string, passage: TextPassage): Range | null {
	const { text: words, before, after, start } = passage;
	const places = occurrences(text, words).map((at) => ({
		at,
		around:
			sharedEnd(text.slice(Math.max(0, at - before.length), at), before) +
			sharedStart(
				text.slice(at + words.length, at + words.length + after.length),
				after,
			),
	}));
	places.sort(
		(a, b) =>
			b.around - a.around || Math.abs(a.at - start) - Math.abs(b.at - start),
	);
	const best = places[0];
	if (!best) return null;
	// A repeated phrase elsewhere is another passage. Shorter words are the same
	// ones when text beside them came along, or when they are a line of their own.
	const beside = before.slice(-24) + after.slice(0, 24);
	const takenOut =
		best.around < 48 && beside.length > 10 && text.includes(beside);
	const line = (left: string, right: string) =>
		/(^|\n)$/.test(left) && /^($|\n)/.test(right);
	const ownLine =
		line(before, after) &&
		line(text.slice(0, best.at), text.slice(best.at + words.length));
	if (words.length < 40 && (takenOut || (best.around < 8 && !ownLine)))
		return null;
	return { from: best.at, to: best.at + words.length };
}

/** The words changed, but the text right before and after them did not. */
function betweenNeighbours(text: string, passage: TextPassage): Range | null {
	const { before, after, start } = passage;
	const longest = passage.text.length * 2 + PASSAGE_CONTEXT;
	for (const size of [64, 24, 10]) {
		const left = before.slice(-size);
		const right = after.slice(0, size);
		const starts = left ? occurrences(text, left) : [0];
		const from = starts
			.map((at) => at + left.length)
			.sort((a, b) => Math.abs(a - start) - Math.abs(b - start))[0];
		if (from === undefined) continue;
		const to = right ? text.indexOf(right, from) : text.length;
		if (to < from || to - from > longest) continue;
		return { from, to };
	}
	return null;
}

const WORD = /[\p{L}\p{M}\p{N}]+|[^\s]/gu;
function wordsIn(text: string, offset: number) {
	return [...text.matchAll(WORD)].map((match) => ({
		word: match[0],
		from: offset + match.index,
		to: offset + match.index + match[0].length,
	}));
}

/** Both the passage and the text beside it changed: line up what is left. */
function alignedWords(text: string, passage: TextPassage): Range | null {
	const { text: words, before, after, start } = passage;
	const reach = PASSAGE_CONTEXT * 4;
	const windowFrom = Math.max(0, start - reach);
	const a = wordsIn(before + words + after, 0).slice(0, 1_500);
	const b = wordsIn(
		text.slice(windowFrom, start + words.length + reach),
		windowFrom,
	).slice(0, 1_500);
	const width = b.length + 1;
	const longest = new Uint16Array((a.length + 1) * width);
	for (let i = a.length - 1; i >= 0; i--)
		for (let j = b.length - 1; j >= 0; j--)
			longest[i * width + j] =
				a[i]!.word === b[j]!.word
					? longest[(i + 1) * width + j + 1]! + 1
					: Math.max(
							longest[(i + 1) * width + j]!,
							longest[i * width + j + 1]!,
						);
	const inside: { from: number; to: number }[] = [];
	const total = a.filter(
		({ from }) => from >= before.length && from < before.length + words.length,
	).length;
	for (let i = 0, j = 0; i < a.length && j < b.length;) {
		if (a[i]!.word === b[j]!.word) {
			const { from } = a[i]!;
			if (from >= before.length && from < before.length + words.length)
				inside.push(b[j]!);
			i++;
			j++;
		} else if (longest[(i + 1) * width + j]! >= longest[i * width + j + 1]!)
			i++;
		else j++;
	}
	if (inside.length < 2 || inside.length * 2 < total) return null;
	const range = { from: inside[0]!.from, to: inside.at(-1)!.to };
	return range.to - range.from > words.length * 2 + PASSAGE_CONTEXT
		? null
		: range;
}

/**
 * Where a passage is now, after the text around it, its place or the passage
 * itself changed. Null when it was deleted. `quick` leaves out the slow search
 * for words that changed together with everything beside them.
 */
export function findPassage(
	text: string,
	passage: TextPassage,
	quick = false,
): Range | null {
	const same = unchanged(text, passage);
	if (same) return same;
	const between = betweenNeighbours(text, passage);
	if (between)
		return text.slice(between.from, between.to).trim() ? between : null;
	return quick ? null : alignedWords(text, passage);
}
