/**
 * The planner reads a source from a picture and can misread it, as with one
 * digit too many. The Mac's receipt only proves that the field holds what the
 * planner wrote. So before typing, that is compared with the text the Mac
 * itself reads in the source windows. Nothing is changed or trimmed, and none
 * of this text is logged or sent.
 */
export type SourceVerdict =
	/** The person's own words hold the text. */
	| "given"
	/** A source holds exactly this text, punctuation included. */
	| "shown"
	/** A source holds nearly this text, and none holds it exactly. */
	| "differs"
	/** Not verified: composed text, or a source the Mac can't read. */
	| "unknown";

/** Said instead of done when text meant to come from another app is unconfirmed. */
export const notChecked =
	"I typed the text but could not check it against its source. Check it before you use it.";

/** Longer text is composed or copied, and comparing it would take too long. */
const NEAR_LENGTH = 200;

const segmenter = new Intl.Segmenter(undefined, { granularity: "word" });
/** Only the runs of spacing count as one, as where a line wraps. */
const spaced = (value: string) =>
	value.normalize("NFC").split(/\s+/u).filter(Boolean).join(" ");

/**
 * Whether the source holds exactly this text, beginning and ending between
 * words: 481 is not in 4810, 4.81 or -481.
 */
function holds(source: string, text: string) {
	let at = source.indexOf(text);
	if (!text || at < 0) return false;
	const edges = new Set([source.length]);
	for (const part of segmenter.segment(source)) edges.add(part.index);
	const number = /^\p{N}/u.test(text);
	for (; at >= 0; at = source.indexOf(text, at + 1))
		if (
			edges.has(at) &&
			edges.has(at + text.length) &&
			!(number && "-−+".includes(source[at - 1] || " "))
		)
			return true;
	return false;
}

export const givenByPerson = (task: string, text: string) =>
	holds(spaced(task).toLowerCase(), spaced(text).toLowerCase());

const COPY = [
	/(?<!\p{L})(?:copy|paste|transfer|transcribe|kopier\p{L}*|übertr[aä]g\p{L}*|übernimm|abschreib\p{L}*)(?!\p{L})/u,
	// "Read the code from Mail into the form", but not "read it and reply".
	/(?<!\p{L})(?:read|take|get|put|enter|type) (?:(?!(?:and|then) )[^.!?;,])*?from (?:(?!(?:and|then) )[^.!?;,])*?into(?!\p{L})/u,
	/(?<!\p{L})lies (?:(?!(?:und|dann) )[^.!?;,])*?aus (?:(?!(?:und|dann) )[^.!?;,])*?(?:in|ins) /u,
];

/**
 * Whether the request is to take text over as it stands. Its text must then be
 * found in the source before it is typed. Anything else may be composed.
 */
export const asksForCopy = (task: string) =>
	COPY.some((pattern) => pattern.test(spaced(task).toLowerCase()));

/** Whether one text becomes the other with at most `limit` characters changed. */
function near(a: string, b: string, limit: number) {
	if (Math.abs(a.length - b.length) > limit) return false;
	let row = Array.from({ length: b.length + 1 }, (_, i) => i);
	for (let i = 1; i <= a.length; i++) {
		const next = Array<number>(b.length + 1).fill(limit + 1);
		if (i <= limit) next[0] = i;
		// Cells further from the diagonal than the limit cannot come back under it.
		const end = Math.min(b.length, i + limit);
		let least = next[0]!;
		for (let j = Math.max(1, i - limit); j <= end; j++) {
			next[j] = Math.min(
				row[j]! + 1,
				next[j - 1]! + 1,
				row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1),
			);
			least = Math.min(least, next[j]!);
		}
		if (least > limit) return false;
		row = next;
	}
	return row[b.length]! <= limit;
}

export function sourceVerdict(
	task: string,
	text: string,
	/** What each source window reads. Never the window typed into. */
	windows: readonly string[],
): SourceVerdict {
	if (givenByPerson(task, text)) return "given";
	const wanted = spaced(text);
	const sources = windows.map(spaced);
	if (sources.some((source) => holds(source, wanted))) return "shown";
	// Too short to tell a misreading from another word.
	if (wanted.length < 3 || wanted.length > NEAR_LENGTH) return "unknown";
	const limit = wanted.length < 5 ? 1 : 2;
	const count = wanted.split(" ").length;
	for (const source of sources) {
		const parts = source.split(" ");
		// One more or less, for a space that was added or lost.
		for (let size = Math.max(1, count - 1); size <= count + 1; size++)
			for (let i = 0; i + size <= parts.length; i++)
				if (near(wanted, parts.slice(i, i + size).join(" "), limit))
					return "differs";
	}
	return "unknown";
}
