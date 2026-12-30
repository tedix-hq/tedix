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

export const isPassageLine = (node: OsRichTextNode) =>
	TEXTBLOCKS.has(node.type);

/**
 * The text of a document, one line per block of text. The editor numbers its
 * text the same way, so a place in one is the same place in the other.
 */
export function passageTextOf(node: OsRichTextNode): string {
	return passageLinesOf(node).join("\n");
}

export function passageLinesOf(node: OsRichTextNode): string[] {
	const lines: string[] = [];
	const visit = (item: OsRichTextNode) => {
		if (isPassageLine(item))
			lines.push(
				(item.content ?? []).map((child) => child.text ?? OBJECT).join(""),
			);
		else item.content?.forEach(visit);
	};
	visit(node);
	return lines;
}

export function passageAt(text: string, from: number, to: number): TextPassage {
	return {
		text: text.slice(from, to),
		before: text
			.slice(Math.max(0, from - PASSAGE_CONTEXT), from)
			.replace(/^[\uDC00-\uDFFF]/, ""),
		after: text.slice(to, to + PASSAGE_CONTEXT).replace(/[\uD800-\uDBFF]$/, ""),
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
		// A few words that are also elsewhere do not say which place is meant.
		if (from === undefined || (size < 64 && starts.length > 1)) continue;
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

/** Every three words in a row, which is rarely the same for two passages. */
const triples = (words: { word: string }[]) =>
	words
		.slice(2)
		.map(
			(last, at) => `${words[at]!.word} ${words[at + 1]!.word} ${last.word}`,
		);

/**
 * The passage was edited and is now somewhere else, as when a section moved or
 * an earlier version was restored: the place that kept most of its words.
 */
function editedElsewhere(
	text: string,
	passage: TextPassage,
): { range: Range; kept: number } | null {
	const own = triples(wordsIn(passage.text, 0));
	// Fewer words do not tell two passages apart.
	if (own.length < 6) return null;
	const words = wordsIn(text, 0);
	const all = triples(words);
	const wanted = new Set(own);
	const inView = new Map<string, number>();
	let best = { kept: 0, at: 0 };
	const far = (at: number) => Math.abs(words[at]!.from - passage.start);
	all.forEach((triple, index) => {
		if (wanted.has(triple)) inView.set(triple, (inView.get(triple) ?? 0) + 1);
		const at = Math.max(0, index - own.length + 1);
		const left = at > 0 ? all[at - 1]! : "";
		const count = inView.get(left);
		if (count === 1) inView.delete(left);
		else if (count) inView.set(left, count - 1);
		const kept = inView.size / wanted.size;
		if (kept > best.kept || (kept === best.kept && far(at) < far(best.at)))
			best = { kept, at };
	});
	// Less than this may be a similar passage, such as the next clause.
	if (best.kept < 0.8) return null;
	const room = Math.ceil(own.length / 4);
	const first = Math.max(0, best.at - room);
	const pairs = inOrder(own, all.slice(first, best.at + own.length + room));
	if (!pairs.length) return null;
	// Words changed at either end still belong to the passage.
	const [ownFrom, from] = pairs[0]!;
	const [ownTo, to] = pairs.at(-1)!;
	const range = {
		from: words[Math.max(0, first + from - ownFrom)]!.from,
		to: words[
			Math.min(words.length - 1, first + to + 2 + (own.length - 1 - ownTo))
		]!.to,
	};
	const oneLine = !passage.text.includes("\n");
	const lineFrom = text.lastIndexOf("\n", words[first + from]!.from - 1) + 1;
	const lineTo = text.indexOf("\n", words[first + to + 2]!.to);
	return {
		kept: best.kept,
		range: oneLine
			? {
					from: Math.max(range.from, lineFrom),
					to: lineTo < 0 ? range.to : Math.min(range.to, lineTo),
				}
			: range,
	};
}

/** The longest run of equal items in the same order, as pairs of positions. */
function inOrder(a: string[], b: string[]): [number, number][] {
	const width = b.length + 1;
	const longest = new Uint16Array((a.length + 1) * width);
	for (let i = a.length - 1; i >= 0; i--)
		for (let j = b.length - 1; j >= 0; j--)
			longest[i * width + j] =
				a[i] === b[j]
					? longest[(i + 1) * width + j + 1]! + 1
					: Math.max(
							longest[(i + 1) * width + j]!,
							longest[i * width + j + 1]!,
						);
	const pairs: [number, number][] = [];
	for (let i = 0, j = 0; i < a.length && j < b.length;) {
		if (a[i] === b[j]) pairs.push([i++, j++]);
		else if (longest[(i + 1) * width + j]! >= longest[i * width + j + 1]!) i++;
		else j++;
	}
	return pairs;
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
	const isInside = ({ from }: { from: number }) =>
		from >= before.length && from < before.length + words.length;
	const total = a.filter(isInside).length;
	const inside = inOrder(
		a.map(({ word }) => word),
		b.map(({ word }) => word),
	).flatMap(([i, j]) => (isInside(a[i]!) ? [b[j]!] : []));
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
	const { start, before, after, text: quoted } = passage;
	if (
		quoted &&
		start >= before.length &&
		text.startsWith(before + quoted + after, start - before.length)
	)
		return { from: start, to: start + quoted.length };
	const same = unchanged(text, passage);
	if (same) return same;
	const between = betweenNeighbours(text, passage);
	const elsewhere = editedElsewhere(text, passage);
	if (elsewhere) {
		const own = triples(wordsIn(passage.text, 0));
		const there = new Set(
			between ? triples(wordsIn(text.slice(between.from, between.to), 0)) : [],
		);
		const kept = new Set(own.filter((triple) => there.has(triple))).size;
		if (elsewhere.kept > kept / new Set(own).size) return elsewhere.range;
	}
	if (between)
		return text.slice(between.from, between.to).trim() ? between : null;
	return quick ? null : alignedWords(text, passage);
}
