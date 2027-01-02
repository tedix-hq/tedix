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
export const partialSourceInput =
	"I sent some text input, but could not confirm all requested text. Check the destination and source before continuing.";

/** Longer text is composed or copied, and comparing it would take too long. */
const NEAR_LENGTH = 200;

const segmenter = new Intl.Segmenter(undefined, { granularity: "word" });
/** Only the runs of spacing count as one, as where a line wraps. */
const spaced = (value: string) =>
	value.normalize("NFC").split(/\s+/u).filter(Boolean).join(" ");

/** Marks that bind what they stand between into one value, as in AB-12-9. */
const BINDER = String.raw`(?:(?![\u2014\u2015])\p{Pd}|[\p{Pc}\u2212./\\@])`;
const ENDS_VALUE = /[\p{L}\p{M}\p{N}]$/u;
const STARTS_VALUE = /^[\p{L}\p{N}]/u;
const ENDS_BOUND = new RegExp(String.raw`[\p{L}\p{M}\p{N}]${BINDER}$`, "u");
const STARTS_BOUND = new RegExp(String.raw`^${BINDER}[\p{L}\p{N}]`, "u");
const COMPONENT = String.raw`[\p{L}\p{N}][\p{L}\p{M}\p{N}]*`;
const NUMERIC_BINDER = String.raw`(?<=\p{N})[:,](?=\p{N})`;
const BOUND_IDENTIFIER = `${COMPONENT}(?:(?:${BINDER}|${NUMERIC_BINDER})${COMPONENT})+`;
const IDENTIFIER = new RegExp(`^${BOUND_IDENTIFIER}$`, "u");
const IDENTIFIERS = new RegExp(
	String.raw`(?<![\p{L}\p{M}\p{N}])${BOUND_IDENTIFIER}`,
	"gu",
);
const ASKS_FOR_PART =
	/\b(?:prefix|suffix|substring|part\s+(?:before|after)|(?:first|last|leading|trailing|middle)\s+(?:[\w-]+\s+){0,2}(?:part|component|segment|section|characters?|digits?))\b/iu;

/** Whether this place is inside one longer value. */
function inside(source: string, at: number) {
	const before = source.slice(Math.max(0, at - 4), at);
	const after = source.slice(at, at + 4);
	return (
		(ENDS_VALUE.test(before) && STARTS_BOUND.test(after)) ||
		(ENDS_BOUND.test(before) && STARTS_VALUE.test(after)) ||
		// A colon or comma binds only digits: 12:30, not Reference:AB-12.
		(/\p{N}$/u.test(before) && /^[:,]\p{N}/u.test(after)) ||
		(/\p{N}[:,]$/u.test(before) && /^\p{N}/u.test(after))
	);
}

/**
 * Whether the source holds exactly this text, beginning and ending between
 * words: 481 is not in 4810, 4.81 or -481. With `whole`, it is also no piece
 * of a longer identifier and no amount without its spaced minus sign.
 */
function holds(lines: string, text: string, whole = false) {
	const source = lines.replaceAll("\n", " ");
	let at = source.indexOf(text);
	if (!text || at < 0) return false;
	const edges = new Set([source.length]);
	for (const part of segmenter.segment(source)) edges.add(part.index);
	const number = /^\p{N}/u.test(text);
	for (; at >= 0; at = source.indexOf(text, at + 1))
		if (
			edges.has(at) &&
			edges.has(at + text.length) &&
			!(number && "-−+".includes(source[at - 1] || " ")) &&
			!(
				whole &&
				(inside(source, at) ||
					inside(source, at + text.length) ||
					// On the same line: at the start of one it marks a list item.
					(/^[\p{N}\p{Sc}]/u.test(text) &&
						/[^\n ] [-\u2212] $/u.test(lines.slice(Math.max(0, at - 4), at))))
			)
		)
			return true;
	return false;
}

export const givenByPerson = (task: string, text: string) =>
	holds(spaced(task).toLowerCase(), spaced(text).toLowerCase());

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

/** As `spaced`, with each line break kept as one. */
const lined = (value: string) =>
	value
		.split(/[\n\r\u2028\u2029]+/u)
		.map(spaced)
		.filter(Boolean)
		.join("\n");

/** A whole component of a longer value, rather than a substring of a word. */
function boundPart(source: string, part: string) {
	if (!STARTS_VALUE.test(part) || !ENDS_VALUE.test(part) || part.includes(" "))
		return false;
	for (
		let at = source.indexOf(part);
		at >= 0;
		at = source.indexOf(part, at + 1)
	) {
		const end = at + part.length;
		if (
			(inside(source, at) || inside(source, end)) &&
			!ENDS_VALUE.test(source.slice(Math.max(0, at - 2), at)) &&
			!/^[\p{L}\p{M}\p{N}]/u.test(source.slice(end, end + 2))
		)
			return true;
	}
	return false;
}

/** A component, prefix or suffix of a structured source value. */
function identifierFragment(identifier: string, part: string) {
	return (
		part !== identifier &&
		/[\p{L}\p{N}]/u.test(part) &&
		(identifier.startsWith(part) ||
			identifier.endsWith(part) ||
			boundPart(identifier, part))
	);
}

/** Whether a proposed whole value can resolve a previously held fragment. */
export function identifierCorrection(
	held: string,
	proposed: string,
	windows: readonly string[],
) {
	const part = spaced(held);
	const whole = spaced(proposed);
	if (!IDENTIFIER.test(whole) || !identifierFragment(whole, part)) return;
	let found = false;
	for (const window of windows)
		for (const [candidate] of window.normalize("NFC").matchAll(IDENTIFIERS)) {
			if (!identifierFragment(candidate, part)) continue;
			if (candidate !== whole) return "unsupported";
			found = true;
		}
	if (found) return "unique";
}

/** Discharge a held value only on an exact delivery or a supported correction. */
export function delivers(
	held: string,
	sent: string,
	windows: readonly string[],
	copiedFromSource: boolean,
) {
	const wanted = spaced(held);
	const written = spaced(sent);
	if (wanted === written && copiedFromSource) return true;
	const correction = identifierCorrection(held, sent, windows);
	if (correction) return correction === "unique" && copiedFromSource;
	const exact = holds(lined(sent), wanted, true);
	const limit = wanted.length < 3 ? 0 : wanted.length < 5 ? 1 : 2;
	if (!exact && (wanted.length > NEAR_LENGTH || !near(wanted, written, limit)))
		return false;
	const count = wanted.split(" ").length;
	const alike = new Set<string>();
	for (const window of windows) {
		const source = spaced(window);
		// A known fragment needs the whole identifier, not a near reading or
		// the same fragment as standalone text with no source check.
		for (const [candidate] of source.matchAll(IDENTIFIERS))
			if (identifierFragment(candidate, wanted)) return false;
		if (exact) continue;
		const parts = source.split(" ");
		for (let i = 0; i + count <= parts.length; i++) {
			const part = parts
				.slice(i, i + count)
				.join(" ")
				.replace(/^\p{P}+|\p{P}+$/gu, "");
			if (near(wanted, part, limit)) alike.add(part);
		}
	}
	return alike.size < 2;
}

export function sourceVerdict(
	task: string,
	text: string,
	/** What each source window reads. Never the window typed into. */
	windows: readonly string[],
	/**
	 * The planner declared the text taken over from something written. Then the
	 * request's own words are no source for it, and only a whole value counts.
	 */
	copied = false,
): SourceVerdict {
	if (!copied && givenByPerson(task, text)) return "given";
	const wanted = spaced(text);
	// A bare mixed identifier that is only part of a source value is not
	// a whole value just because the planner said it composed the text.
	const checkFragment =
		!copied &&
		IDENTIFIER.test(wanted) &&
		/\p{L}/u.test(wanted) &&
		/\p{N}/u.test(wanted) &&
		!ASKS_FOR_PART.test(task);
	if (
		windows.some((window) =>
			holds(lined(window), wanted, copied || checkFragment),
		)
	)
		return "shown";
	const sources = windows.map(spaced);
	if (checkFragment && sources.some((source) => boundPart(source, wanted)))
		return "differs";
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
