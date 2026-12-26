/**
 * Finds billing figures whose label is somewhere else: a "Plan usage" heading
 * with the share on the next line, a sentence wrapped in the middle, a table
 * column. The filter for one sentence sees no billing words next to such a
 * number, so the label and the value are put together and judged as one.
 */

/** Takes the figures out of one sentence that has its label beside it. */
export type SentenceFilter = (sentence: string) => string;

/**
 * Names a plan or credit reading. "The plan:" alone often lists steps to take,
 * and "Allowance pacing" names who picked a route.
 */
const READING =
	/\b(?:allowances?(?! pacing)|headroom|credits?|quotas?|(?<!load )balances?|(?:plan|subscription|session|weekly|monthly|daily|rate|\d+[- ]?h(?:ours?)?) (?:plan|usage|use|used|left|remaining|limits?|windows?|pace|readings?|percentage|level)|(?:used|left|remaining|usage) (?:of|on|in|from) (?:(?:the|its|your|our|this|each|every) )?(?:[\w-]+ )?(?:plan|subscription)|plan (?:is|was|has been) (?:used|left)|(?<!\b(?:cpu|gpu|memory|ram|heap|disk|storage|token) )usage)\b/i;
/** The same without "usage" or "rate limits", which also head other lists. */
const PLAN_OR_CREDIT =
	/\b(?:allowances?(?! pacing)|headroom|credits?|quotas?|(?<!load )balances?|(?:plan|subscription|session|weekly|\d+[- ]?h(?:ours?)?) (?:plan|usage|use|used|left|remaining|limits?|windows?|pace|readings?|percentage|level)|plan (?:is|was|has been) (?:used|left))\b/i;
/** Heads a list of amounts. Only money under it counts. */
const COST = /\b(?:costs?|spend|spending|spent|charged|billed)\b/i;
/** What a number measures when it is not a billing reading. */
const OTHER = String.raw`(?:tests?|specs?|checks|coverage|cpu|gpu|memory|ram|heap|disk|storage|accuracy|confidence|success|progress|probability|pass(?:ed|es|ing)?|fail(?:ed|ing|ures?)|files?|lines?|rows?|pages?|smaller|larger|faster|slower|fewer|likely|expected|complete[d]?|done)`;
const OTHER_BEFORE = new RegExp(
	String.raw`^[^\d%]*\b${OTHER}\b[^\d%]{0,20}\d`,
	"i",
);
const OTHER_AFTER = new RegExp(
	String.raw`\d\s?(?:%|percent)\s(?:of (?:the |all |its |our )?(?:[\w-]+ )?)?${OTHER}\b`,
	"i",
);
const OTHER_HEADING = new RegExp(String.raw`\b${OTHER}\b`, "i");

const UNIT = String.raw`\s?(?:%|percent\b|(?:percentage )?points\b|usd\b|eur\b|dollars?\b|euros?\b|[kmb]\b)?`;
const VALUE = String.raw`(?:[$€£]\s?)?\d[\d.,]*${UNIT}(?:\s?(?:\/|of|out of)\s?[$€£]?\d[\d.,]*${UNIT})?`;
/** A line that holds a value and nothing that says what it measures. */
const BARE = new RegExp(
	String.raw`^[^\w$€£]*(?:(?:about|around|roughly|now|currently|at|is|was|it is|it's|only|still|already|codex|claude)\s+)*${VALUE}(?:\s+(?:used|left|remaining|spent|available|so far|now|today|this week))*[^\w%]*$`,
	"i",
);
/** "Codex: 61": a name and a number without a unit, under a heading. */
const NAMED_VALUE = new RegExp(
	String.raw`^[^\w$€£]*(?:([A-Za-z][\w ./()-]{0,40}?)\s?(?:[:=|–—]|-(?= ))\s*)?${VALUE}[^\w%]*$`,
	"i",
);
const COUNTED =
	/\b(?:tokens?|attempts?|runs?|turns?|versions?|work|commits?|ids?|numbers?|counts?|seconds?|minutes?|hours?|days?|dates?|time|resets?|started|updated|max|min)\b/i;
const NUMBER = /(?<![\w./-])(?:[$€£]\s?)?\d[\d.,]*(?:\s?%)?(?![\w-])/g;
const SHARE = /\d[\d.,]*\s?(?:%|percent\b|(?:percentage )?points\b)/gi;
/** Marks where a text starts and ends inside JSON that was cut. */
export const CUT_TEXT = "\u0001";
/**
 * Read elsewhere as JSON or as a routing receipt, or the edge of a quoted
 * note. A label does not reach past it.
 */
const EDGE = new RegExp(
	String.raw`^\s*(?:\{\s*["}]|\[\s*["[{\]]|Runner choice:|<<<|${CUT_TEXT})`,
);
/** A rule or a code fence stands between a label and its value unseen. */
const RULE = /^\s*(?:```|~~~|[-=*_]{3,}\s*$)/;
const TABLE_ROW = /^\s*\|[^|]*\|/;
const MARKDOWN_HEADING = /^\s*(#{1,6})\s/;
const LIST_ITEM = /^\s*(?:[-*+•]|\d+[.)])\s/;

const holdsNumber = (text: string) => /\d/.test(text);

/** A label in plain words: "planUsage" and "_Plan usage_" are "plan usage". */
export const plainLabel = (text: string) =>
	text
		.replace(/([a-z])([A-Z])/g, "$1 $2")
		.replace(/[\s_*`~-]+/g, " ")
		.trim();

/** The value without its figure, judged beside its label. */
function judge(
	label: string,
	value: string,
	filter: SentenceFilter,
	withheld: string,
	labelLast = false,
): string {
	if (OTHER_BEFORE.test(value) || OTHER_AFTER.test(value)) return value;
	label = plainLabel(label);
	const joined = labelLast ? `${value}\n${label}` : `${label}\n${value}`;
	const parts = filter(joined).split("\n");
	const kept = parts.length === 2 ? parts[labelLast ? 0 : 1]! : withheld;
	// "61 / 100 %" is one reading.
	if (kept !== value)
		return BARE.test(value) ? kept.replace(NUMBER, withheld) : kept;
	if (!READING.test(label)) return value;
	const named = NAMED_VALUE.exec(value);
	return (
		named &&
		PLAN_OR_CREDIT.test(label) &&
		!COUNTED.test(named[1] ?? "") &&
		!OTHER_HEADING.test(named[1] ?? "")
			? value.replace(NUMBER, withheld)
			: value
	).replace(SHARE, withheld);
}

/** A line that names what follows it: a heading, a label or a list intro. */
function headingLevel(line: string): number | null {
	const markdown = MARKDOWN_HEADING.exec(line);
	if (markdown) return markdown[1]!.length;
	const text = line.replace(/[*_`\s]+$/g, "").trim();
	if (text.endsWith(":")) return 7;
	if (/^\s*(\*\*|__).+\1\s*$/.test(line)) return 7;
	// A short sentence can be a heading too: "How much of the plan is used?"
	if (/[.?]$/.test(text) && text.length <= 40 && READING.test(plainLabel(text)))
		return 8;
	return text.length <= 60 && !/[.!?;,]$/.test(text) && !BARE.test(text)
		? 8
		: null;
}

function tableCells(
	line: string,
	header: string[],
	heading: string | null,
	filter: SentenceFilter,
	withheld: string,
): string {
	const cells = line.split("|");
	return cells
		.map((cell, at) => {
			if (!holdsNumber(cell)) return cell;
			const labels = [header[at], cells[1], heading];
			return labels.reduce<string>(
				(kept, label) =>
					label?.trim() && label !== cell && holdsNumber(kept)
						? judge(label, kept, filter, withheld)
						: kept,
				cell,
			);
		})
		.join("|");
}

/** The text without figures whose label is on another line or in another sentence. */
export function withoutSplitReadings(
	text: string,
	filter: SentenceFilter,
	withheld: string,
): string {
	if (!holdsNumber(text) || !/[\n.;!?]/.test(text)) return text;
	// "1. " numbers a list and ends no sentence.
	const parts = text.split(
		/(\n|(?<=[.;!?])(?<!(?:^|\n)[^\S\n]*\d{1,2}\.)[^\S\r\n]+)/,
	);
	const next = [...parts];
	let heading: { text: string; level: number } | null = null;
	/** Prose belongs to a heading only in the first paragraph under it. */
	let paragraphs = 0;
	let header: string[] | null = null;
	let previous: { text: string; ended: boolean } | null = null;
	let empty = true;
	for (let at = 0; at < parts.length; at += 2) {
		const part = parts[at]!;
		const newLine = at === 0 || parts[at - 1] === "\n";
		if (!part.trim()) {
			if (newLine) empty = true;
			continue;
		}
		if (RULE.test(part)) continue;
		const starts = empty;
		empty = false;
		if (EDGE.test(part)) {
			heading = header = previous = null;
			continue;
		}
		if (newLine && TABLE_ROW.test(part)) {
			if (!header) header = part.split("|");
			else
				next[at] = tableCells(
					part,
					header,
					heading?.text ?? null,
					filter,
					withheld,
				);
			previous = null;
			continue;
		}
		header = null;
		if (starts && heading) paragraphs++;

		if (holdsNumber(part)) {
			const labels: [label: string, last: boolean][] = [];
			const bare = BARE.test(part);
			let after = at + 2;
			while (
				after < parts.length &&
				(!parts[after]!.trim() || RULE.test(parts[after]!))
			)
				after += 2;
			const following = parts[after];
			// A label can stand over its value or, as on a card, under it.
			if (previous && bare) labels.push([previous.text, false]);
			if (
				following &&
				!EDGE.test(following) &&
				((bare && !previous) ||
					// A sentence that was wrapped goes on in lower case.
					(parts[at + 1] === "\n" &&
						!/[.!?;:]\s*$/.test(part) &&
						/^\s*[a-z%]/.test(following)))
			)
				labels.push([following, true]);
			if (
				previous &&
				!previous.ended &&
				!starts &&
				newLine &&
				/^\s*[a-z\d$€£]/.test(part) &&
				!LIST_ITEM.test(part)
			)
				labels.push([previous.text, false]);
			if (
				heading &&
				(paragraphs <= 1 ||
					bare ||
					LIST_ITEM.test(part) ||
					NAMED_VALUE.test(part) ||
					/^[^.!?]{1,60}[:|=–—]/.test(part))
			)
				labels.push([heading.text, false]);
			for (const [label, last] of labels)
				next[at] = judge(label, next[at]!, filter, withheld, last);
		}

		// Only a whole line can be a heading.
		const level =
			newLine && (at + 1 >= parts.length || parts[at + 1] === "\n")
				? headingLevel(part)
				: null;
		if (level !== null) {
			const label = plainLabel(part);
			if (
				(READING.test(label) || COST.test(label)) &&
				!OTHER_BEFORE.test(part)
			) {
				heading = { text: part, level };
				paragraphs = 0;
			} else if (
				heading &&
				!holdsNumber(part) &&
				(OTHER_HEADING.test(part) || (level < 7 && level <= heading.level))
			)
				heading = null;
		}
		previous = {
			text: part,
			ended: /[.!?;]\s*$/.test(part) || (level !== null && level < 8),
		};
	}
	return next.join("");
}

type Primitive = string | number | boolean | null;
const isPrimitive = (value: unknown): value is Primitive =>
	value === null || /^(?:string|number|boolean)$/.test(typeof value);

/** Keys of a pair such as `{ label: "Plan usage", value: "61%" }`. */
const LABEL_KEY = /^(?:label|name|heading|metric|key|window|title)$/i;
const VALUE_KEY =
	/^(?:value|text|body|detail|percent|percentage|pct|amount|reading|current)$/i;

/**
 * One list or record whose label and value are separate entries: lines of a
 * note, rows of a table or a label and value pair. Deeper levels are left to
 * the caller, which visits them in turn. Returns the same value when nothing
 * changes. Records with fixed fields keep their numbers: `numbers` is off.
 */
export function withoutSplitEntries<T>(
	value: T,
	filter: SentenceFilter,
	withheld: string,
	numbers?: boolean,
): T;
export function withoutSplitEntries(
	value: unknown,
	filter: SentenceFilter,
	withheld: string,
	numbers = true,
): unknown {
	const judged = (labels: unknown[], entry: unknown) => {
		if (typeof entry !== "string" && !(numbers && typeof entry === "number"))
			return entry;
		const text = String(entry);
		if (!holdsNumber(text) || text.includes("\n")) return entry;
		const kept = labels.reduce<string>(
			(shown, label) =>
				typeof label === "string" && label.trim() && holdsNumber(shown)
					? judge(label, shown, filter, withheld)
					: shown,
			text,
		);
		return kept === text ? entry : kept;
	};
	if (Array.isArray(value)) {
		if (!value.length) return value;
		let next: unknown[] = value;
		if (value.every((row) => Array.isArray(row) && row.every(isPrimitive))) {
			const [header] = value as Primitive[][];
			next = (value as Primitive[][]).map((row, at) =>
				row.map((cell, column) =>
					judged([at ? header![column] : null, column ? row[0] : null], cell),
				),
			);
			return JSON.stringify(next) === JSON.stringify(value) ? value : next;
		}
		if (!value.every(isPrimitive) || !value.some((e) => typeof e === "string"))
			return value;
		// The entries read as the lines of one note.
		const texts = value.map((entry) => String(entry));
		const lines = withoutSplitReadings(
			texts.join("\n"),
			filter,
			withheld,
		).split("\n");
		let line = 0;
		next = texts.map((text, at) => {
			const size = text.split("\n").length;
			const kept = lines.slice(line, line + size).join("\n");
			line += size;
			return kept === text || (typeof value[at] !== "string" && !numbers)
				? value[at]
				: kept;
		});
		return next.some((entry, at) => entry !== value[at]) ? next : value;
	}
	const entries = Object.entries(value as Record<string, unknown>);
	const labels = entries.flatMap(([key, entry]) =>
		LABEL_KEY.test(key) && typeof entry === "string" ? [entry] : [],
	);
	if (!labels.length) return value;
	let changed = false;
	const next = entries.map(([key, entry]) => {
		if (!VALUE_KEY.test(key)) return [key, entry] as const;
		const text = String(entry);
		// Prose under a title is about its own subject; a bare value is not.
		if (!BARE.test(text)) return [key, entry] as const;
		const kept = judged(labels, entry);
		changed ||= kept !== entry;
		return [key, kept] as const;
	});
	return changed ? Object.fromEntries(next) : value;
}

/**
 * Whether separate answers of one turn give a reading together: one names it
 * and another holds a share that says nothing about itself.
 */
export function holdsSplitReading(answers: readonly string[]): boolean {
	const lines = answers
		.flatMap((text) => text.split("\n"))
		.filter((line) => line.trim());
	return (
		lines.some((line) => READING.test(plainLabel(line))) &&
		lines.some(
			(line, at) =>
				BARE.test(line) &&
				/\d\s?(?:%|percent)/i.test(line) &&
				!OTHER_HEADING.test(lines[at - 1] ?? ""),
		)
	);
}

const PLAN_SHARE =
	/\b(?:allowances?(?! pacing)|headroom|(?:plan|subscription) (?:usage|used|left|remaining|limits?)|(?:session|weekly|\d+[- ]?h(?:ours?)?) (?:plan|usage|limits?|windows?))\b|\b(?:used|using|left|remaining)\b.{0,40}(?:%|percent) of (?:the|its|your|our) (?:[\w-]+ )?(?:plan|subscription)\b/i;

/**
 * Whether text that can also be about a customer's own money quotes a share of
 * a plan. Amounts and credits do not count here.
 */
export function holdsPlanShare(text: string): boolean {
	const filter = (sentence: string) =>
		PLAN_SHARE.test(plainLabel(sentence)) &&
		!OTHER_BEFORE.test(sentence) &&
		!OTHER_AFTER.test(sentence)
			? sentence.replace(/\d[\d.,]*\s?(?:%|percent\b)/gi, "")
			: sentence;
	const shares = (value: string) =>
		value.match(/\d\s?(?:%|percent\b)/gi)?.length ?? 0;
	return (
		text.split(/\n|(?<=[.;!?])\s+/).some((part) => filter(part) !== part) ||
		shares(withoutSplitReadings(text, filter, "")) < shares(text)
	);
}
