import {
	billingEvidence,
	type FigureContext,
	isOwnedLabel,
	namesNothingElse,
	namesOtherSubject,
} from "./billing-evidence";
import { speaksOfRouting } from "./work-billing-figures";

/**
 * Finds the label of a billing figure when it is somewhere else: a "Plan usage"
 * heading with the share on the next line, a sentence wrapped in the middle, a
 * table column. This file only says which label a value belongs to;
 * `billing-evidence` decides what the two say together.
 */

/** Takes the billing figures out of one sentence, read with its label. */
export type SentenceFilter = (
	sentence: string,
	context?: FigureContext,
) => string;

/** Heads a list of amounts. Only money under it counts. */
const COST = /\b(?:costs?|spend|spending|spent|charged|billed)\b/i;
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
/** Marks where a text starts and ends inside JSON that was cut. */
export const CUT_TEXT = "\u0001";
/**
 * Read elsewhere as JSON or as a routing receipt, or the edge of a quoted
 * note. A label does not reach past it.
 */
const EDGE = new RegExp(
	String.raw`^\s*(?:\{\s*["}]|\[\s*["[{\]]|Runner choice:|<<<|${CUT_TEXT})`,
);
export const isSpecialLine = (line: string) => EDGE.test(line);
/** A rule or a code fence stands between a label and its value unseen. */
const RULE = /^\s*(?:```|~~~|[-=*_]{3,}\s*$)/;
const TABLE_ROW = /^\s*\|[^|]*\|/;
const MARKDOWN_HEADING = /^\s*(#{1,6})\s/;
const LIST_ITEM = /^\s*(?:[-*+•]|\d+[.)])\s/;

/** Whether a label can head readings: "Plan usage", "Weekly", "Credits left". */
const namesReading = (label: string) => billingEvidence(label, "amount") > 0;
/** Whether a label says that what follows is about something else. */
const namesOther = (label: string) =>
	billingEvidence(label, "amount") < 2 &&
	(namesOtherSubject(label) || isOwnedLabel(label));

const HOLDS_SHARE = /\d\s?(?:%|percent\b)/i;
export const holdsShare = (text: string) => HOLDS_SHARE.test(text);
const holdsNumber = (text: string) => /\d/.test(text);

/** A line that names what follows it: a heading, a label or a list intro. */
function headingLevel(line: string): number | null {
	const markdown = MARKDOWN_HEADING.exec(line);
	if (markdown) return markdown[1]!.length;
	const text = line.replace(/[*_`\s]+$/g, "").trim();
	if (text.endsWith(":")) return 7;
	if (/^\s*(\*\*|__).+\1\s*$/.test(line)) return 7;
	// A short sentence can be a heading too: "How much of the plan is used?"
	if (/[.?]$/.test(text) && text.length <= 40 && namesReading(text)) return 8;
	return text.length <= 60 && !/[.!?;,]$/.test(text) && !BARE.test(text)
		? 8
		: null;
}

/** What a figure without a subject of its own is about in a routing note. */
export const ROUTING_LABEL = "Allowance forecast";
const FORECAST = /\b(?:forecasts?|projected|projection)\b/i;
/** "Weekly forecast", "Routing forecast", but not "Rollout plan forecast". */
const ROUTE_FORECAST =
	/\b(?:allowance|plan|subscription|quota|usage|weekly|pace|pacing|routing|route|runner) forecasts?\b/i;
const namesRouteForecast = (line: string) =>
	ROUTE_FORECAST.test(line) && namesNothingElse(line);
const HOLDS_UNIT =
	/\d\s?(?:%|percent\b|(?:percentage )?points\b|usd\b|eur\b|per run\b|days short\b)|[$€£]\s?\d/i;

/** The lines that stand in a note that says how Work was routed. */
function routingLines(lines: readonly string[]): boolean[] {
	const routed: boolean[] = [];
	let from = 0;
	const close = (until: number) => {
		const routing = lines
			.slice(from, until)
			.some((line) => speaksOfRouting(line) || namesRouteForecast(line));
		while (routed.length < until) routed.push(routing);
		from = until;
	};
	for (const [at, line] of lines.entries())
		// A receipt is part of its note; other special lines are its edge.
		if (EDGE.test(line) && !speaksOfRouting(line)) close(at);
	close(lines.length);
	return routed;
}

/**
 * Whether a part of a routing note gives the route's forecast: it says so, or
 * the words over it do, or it is a figure and nothing says what it measures.
 */
function isRoutingFigure(
	part: string,
	section: string | null,
	previous: { text: string; label: boolean } | null,
): boolean {
	const forecast = [part, section ?? "", previous?.label ? previous.text : ""]
		.filter((text) => FORECAST.test(text))
		.some((text) => !namesOther(text));
	if (forecast) return !previous?.label || !namesOther(previous.text);
	const clears = (text: string) =>
		!speaksOfRouting(text) && !namesNothingElse(text);
	return (
		HOLDS_UNIT.test(part) &&
		namesNothingElse(part) &&
		!(section && clears(section)) &&
		!(
			previous &&
			(previous.label ? clears(previous.text) : namesOther(previous.text))
		)
	);
}

const contextOf = (value: string, labels: readonly string[]) => ({
	labels: labels.filter((label) => label.trim()),
	bare: BARE.test(value) || NAMED_VALUE.test(value),
});

function tableCells(
	line: string,
	header: string[],
	heading: string | null,
	filter: SentenceFilter,
	routing: boolean,
): string {
	const cells = line.split("|");
	return cells
		.map((cell, at) => {
			if (!holdsNumber(cell)) return cell;
			// A row's name and its column say together what a cell holds.
			const own = at > 1 ? `${cells[1]} ${header[at] ?? ""}` : header[at];
			const routed =
				routing &&
				isRoutingFigure(cell, null, { text: own ?? "", label: true });
			return filter(
				cell,
				contextOf(cell, [
					own ?? "",
					heading ?? "",
					routed ? ROUTING_LABEL : "",
				]),
			);
		})
		.join("|");
}

/**
 * The text with every sentence judged beside its label. `special` answers for
 * a line that is no prose, such as JSON or a routing receipt, and returns
 * undefined for any other line.
 */
export function withoutSplitReadings(
	text: string,
	filter: SentenceFilter,
	special: (line: string, next: string | undefined) => string | undefined,
): string {
	if (!holdsNumber(text)) return text;
	const lines = text.split("\n");
	const routing = routingLines(lines);
	const answers = lines.map((line, at) =>
		EDGE.test(line) || holdsNumber(line)
			? special(line, lines[at + 1])
			: undefined,
	);
	// "1. " numbers a list and ends no sentence.
	const parts = text.split(
		/(\n|(?<=[.;!?])(?<!(?:^|\n)[^\S\n]*\d{1,2}\.)[^\S\r\n]+)/,
	);
	const next = [...parts];
	let row = 0;
	let heading: { text: string; level: number } | null = null;
	/** Prose belongs to a heading only in the first paragraph under it. */
	let paragraphs = 0;
	/** The last markdown heading or intro, whatever it is about. */
	let section: string | null = null;
	let header: string[] | null = null;
	let previous: { text: string; ended: boolean; label: boolean } | null = null;
	let empty = true;
	for (let at = 0; at < parts.length; at += 2) {
		const part = parts[at]!;
		const newLine = at === 0 || parts[at - 1] === "\n";
		if (at > 0 && newLine) row++;
		const answer = answers[row];
		if (answer !== undefined) {
			// The whole line is answered at its first part.
			next[at] = newLine ? answer : "";
			if (!newLine) next[at - 1] = "";
			heading = section = header = previous = null;
			empty = false;
			continue;
		}
		if (!part.trim()) {
			if (newLine) empty = true;
			continue;
		}
		if (RULE.test(part)) continue;
		const starts = empty;
		empty = false;
		if (newLine && TABLE_ROW.test(part)) {
			if (!header) header = part.split("|");
			else
				next[at] = tableCells(
					part,
					header,
					heading?.text ?? null,
					filter,
					routing[row]!,
				);
			previous = null;
			continue;
		}
		header = null;
		if (starts && heading) paragraphs++;

		if (holdsNumber(part)) {
			const labels: string[] = [];
			const bare = BARE.test(part);
			let after = at + 2;
			while (
				after < parts.length &&
				(!parts[after]!.trim() || RULE.test(parts[after]!))
			)
				after += 2;
			const following = parts[after];
			// A label can stand over its value or, as on a card, under it.
			const behind =
				following &&
				!EDGE.test(following) &&
				!BARE.test(following) &&
				((bare && (!previous || (starts && after === at + 2))) ||
					// A sentence that was wrapped goes on in lower case.
					(parts[at + 1] === "\n" &&
						!/[.!?;:]\s*$/.test(part) &&
						/^\s*[a-z%]/.test(following)))
					? following
					: undefined;
			const before =
				previous &&
				!previous.ended &&
				!starts &&
				newLine &&
				/^\s*[a-z\d$€£]/.test(part) &&
				!bare &&
				!LIST_ITEM.test(part)
					? previous.text
					: undefined;
			// A sentence before a value can name it, but takes nothing from it.
			if (previous && bare && (previous.label || !namesOther(previous.text)))
				labels.push(previous.text);
			if (
				heading &&
				(paragraphs <= 1 ||
					bare ||
					LIST_ITEM.test(part) ||
					NAMED_VALUE.test(part) ||
					/^[^.!?]{1,60}[:|=–—]/.test(part))
			)
				labels.push(heading.text);
			if (routing[row] && isRoutingFigure(part, section, previous))
				labels.push(ROUTING_LABEL);
			next[at] = filter(part, {
				labels,
				before,
				behind,
				bare: bare || NAMED_VALUE.test(part),
			});
		}

		// Only a whole line can be a heading.
		const level =
			newLine && (at + 1 >= parts.length || parts[at + 1] === "\n")
				? headingLevel(part)
				: null;
		if (level !== null) {
			if (level < 8) section = part;
			// "61% of tests pass" is a result, not a heading for the next line.
			const other = namesOther(part);
			if (other ? !holdsShare(part) : namesReading(part) || COST.test(part)) {
				heading = { text: part, level };
				paragraphs = 0;
			} else if (heading && level < 7 && level <= heading.level) heading = null;
		}
		previous = {
			text: part,
			ended: /[.!?;]\s*$/.test(part) || (level !== null && level < 8),
			label: level !== null,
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

/** One entry beside its labels. The same entry when nothing is taken out. */
function judgeEntry(
	entry: unknown,
	labels: string[],
	filter: SentenceFilter,
	share = false,
): unknown {
	const text = share && typeof entry === "number" ? `${entry}%` : String(entry);
	const kept = filter(text, contextOf(text, labels));
	return kept === text ? entry : kept;
}

/**
 * A list whose entries belong together: the rows of a table or the lines of a
 * note. Null for any other list, whose entries stand alone. Fixed fields keep
 * their numbers: `numbers` is off for them.
 */
export function judgeList(
	list: readonly unknown[],
	filter: SentenceFilter,
	text: (lines: string) => string,
	numbers = true,
): unknown[] | null {
	const judged = (entry: unknown) =>
		typeof entry === "string" || (numbers && typeof entry === "number");
	if (
		list.length > 1 &&
		list.every((row) => Array.isArray(row) && row.every(isPrimitive))
	) {
		const rows = list as Primitive[][];
		return rows.map((row, at) =>
			row.map((cell, column) => {
				if (!judged(cell) || !holdsNumber(String(cell))) return cell;
				const top = at ? String(rows[0]![column] ?? "") : "";
				const name = column ? String(row[0] ?? "") : "";
				return judgeEntry(cell, [`${name} ${top}`.trim()], filter);
			}),
		);
	}
	const rows = list.every((row) => Array.isArray(row)) ? null : list;
	if (!rows?.every(isPrimitive) || !rows.some((e) => typeof e === "string"))
		return null;
	const texts = rows.map(String);
	const joined = texts.join("\n");
	const lines = text(joined).split("\n");
	if (lines.length !== joined.split("\n").length) return null;
	let line = 0;
	return texts.map((entry, at) => {
		const size = entry.split("\n").length;
		const kept = lines.slice(line, line + size).join("\n");
		line += size;
		return kept === entry || !judged(rows[at]) ? rows[at] : kept;
	});
}

/**
 * The value of a label and value pair, judged beside its label. Undefined when
 * this field is not such a value and stands alone.
 */
export function judgePair(
	record: Record<string, unknown>,
	key: string,
	filter: SentenceFilter,
	numbers = true,
): unknown {
	const entry = record[key];
	if (
		!VALUE_KEY.test(key) ||
		!(typeof entry === "string" || (numbers && typeof entry === "number")) ||
		// Prose under a title is about its own subject; a bare value is not.
		!BARE.test(String(entry))
	)
		return undefined;
	const labels = Object.entries(record).flatMap(([name, label]) =>
		LABEL_KEY.test(name) && typeof label === "string" && label.trim()
			? [label]
			: [],
	);
	if (!labels.length) return undefined;
	return judgeEntry(entry, [labels.join(" ")], filter, /^perc|^pct/i.test(key));
}

/** A share that says nothing about what it measures. */
export const isBareShare = (line: string) =>
	BARE.test(line) && holdsShare(line);
