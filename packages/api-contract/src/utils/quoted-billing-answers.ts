/**
 * Task text in which someone wrote down what a billing read returned. A task
 * has one text for every reader: agents, members and the settlement check read
 * the same words, so the figures leave the stored text and the words stay.
 */
import type { JsonValue } from "../schemas/common";
import { BILLING_FIGURES_PATH } from "./billing-figure-tools";
import { namesBillingRead, withoutReadsIn } from "./withheld-billing";
import { amountClauses } from "./work-billing-notes";

const WITHHELD = `[see ${BILLING_FIGURES_PATH}]`;

const NUMBER = String.raw`\d[\d.,]*(?<![.,])(?:\s?[kmb]\b)?`;
/** Money, a share, or a count of credits or tokens, whatever the sentence says. */
const FIGURE = String.raw`[$€£]\s?${NUMBER}|\b(?:usd|eur)\s?${NUMBER}|${NUMBER}\s?(?:%|percent\b|(?:usd|eur|dollars?|euros?|credits?|tokens?)\b)`;
/** What else a read counts: "812 calls", "31 of 40", "31/40". */
const COUNT = String.raw`${NUMBER}\s?(?:of|/)\s?${NUMBER}|${NUMBER}\s?(?:(?:unpriced|failed|settled|expired|paid|open)\s)?(?:calls?|runs?|invoices?|attempts?|input|output)\b`;
const FIGURES = new RegExp(FIGURE, "gi");
const COUNTS = new RegExp(COUNT, "gi");

/** Numbers that say which or when, not how much. */
const MONTH = "(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*";
const PLACE = new RegExp(
	[
		String.raw`\b[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\b`,
		String.raw`\d{4}-\d\d(?:-\d\d)?(?:[t ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?z?)?`,
		String.raw`\d{1,2}:\d\d(?::\d\d)?(?:\.\d+)?z?`,
		String.raw`\b\d{1,2}\.?\s${MONTH}\b(?:\s\d{4}\b)?(?:\s\d{4}z?\b)?`,
		String.raw`\b${MONTH}\s\d{1,2}\b(?!:)(?:,?\s\d{4}\b)?`,
		String.raw`\b(?:work|version|revision|rev|step|status|error|code|line|port|phase|page|priority|round|http)\s#?\d+`,
		// A call's own arguments: "limit: 100".
		String.raw`\b(?:limit|offset|top|first|last|timeout)["']?(?:\s?[:=])?\s?\d+`,
		String.raw`^\s*\d+[.)]\s`,
	].join("|"),
	"gim",
);
/** Case matters here: "5m" is a time, "5M" an amount. */
const DURATION =
	/\d[\d.,]*(?:\s|-)?(?:ms|s|sec|seconds?|m|min|minutes?|h|hours?|d|days?|weeks?|months?)\b/g;
/** A number or "3/40" by itself: not part of a name, version, path or link. */
const LOOSE_NUMBER = new RegExp(
	String.raw`(?<![\w./@#~-])(?:~|-)?\.?${NUMBER}(?:\s?/\s?${NUMBER})?(?![\w@]|[.-]\w|/(?!(?:h|hour|d|day|week|mo|month|run|call)\b)\w)`,
	"gi",
);

/** A target someone set is no answer: "under 5% of runs". */
const GOAL_SENTENCE =
	/\b(?:done when|done looks like|accept\w*|target|goal|must|should|falls? below|until|expect\w*|at most|no more than)\b/i;
const LIMIT = new RegExp(
	String.raw`(?:\b(?:under|below|fewer than|less than|more than|over|above|at most|at least|no more than|within|up to|cap(?: of)?|limit(?: of)?|target(?: of)?)|[<>≤≥]=?)\s*(?:${FIGURE}|${NUMBER})`,
	"gi",
);

/** Same length without digits, so that places in the text stay the same. */
const masked = (text: string) => text.replace(/\d/g, "~");

/** The text with every number masked that is a target. */
const withoutGoals = (text: string, goal: boolean) =>
	text
		.split(/((?<=[.;!?])\s+|\n)/)
		.map((sentence) =>
			goal || GOAL_SENTENCE.test(sentence)
				? sentence.replace(LIMIT, masked)
				: sentence,
		)
		.join("");
const withoutPlaces = (text: string) =>
	text.replace(PLACE, masked).replace(DURATION, masked);

/** Whether a line gives an answer: "31 of 40" says that only beside the read. */
const givesAnswer = (line: string, goal: boolean) => {
	const readings = withoutGoals(line, goal);
	return (
		readings.search(FIGURES) >= 0 ||
		(namesBillingRead(line) && withoutPlaces(readings).search(COUNTS) >= 0)
	);
};

/** Replaces what the pattern finds in `readable`, which is as long as `text`. */
function withhold(text: string, readable: string, pattern: RegExp): string {
	let next = "";
	let at = 0;
	for (const match of readable.matchAll(pattern)) {
		next += text.slice(at, match.index) + WITHHELD;
		at = match.index + match[0].length;
	}
	return next + text.slice(at);
}

const LISTED = /^\s*(?:[|{[>]|```|[-*•]\s|\d+[.)]\s)/;

/**
 * The parts between blank lines that give the answer: each that names the
 * read, and the lists, tables and code that follow it.
 */
function answerParts(parts: readonly string[]): boolean[] {
	let open = false;
	let fenced = false;
	return parts.map((part) => {
		const lines = part.split("\n").filter((line) => line.trim());
		if (!lines.length) return open;
		const first = lines[0]!;
		const announces =
			/:\s*$/.test(first) && (lines.length === 1 || LISTED.test(lines[1]!));
		open =
			namesBillingRead(part) ||
			(open && (fenced || LISTED.test(first) || announces));
		if (part.match(/^\s*```/gm)?.length === 1) fenced = !fenced;
		return open;
	});
}

function withoutAnswers(text: string, goal: boolean): string {
	const pieces = text.split(/(\n\s*\n)/);
	const answers = answerParts(pieces);
	const lineGivesAnswer = (line: string) =>
		namesBillingRead(line)
			? amountClauses(line).some(
					(clause, index) =>
						index % 2 === 0 &&
						namesBillingRead(clause) &&
						givesAnswer(clause, goal),
				)
			: givesAnswer(line, goal);
	// A text that only names a read keeps all its numbers.
	if (
		!pieces.some(
			(piece, at) => answers[at] && piece.split("\n").some(lineGivesAnswer),
		)
	)
		return text;
	/** Whether the last line gave numbers of the answer. */
	let giving = false;
	return pieces
		.map((piece, at) =>
			piece
				.split("\n")
				.map((line) => {
					// Lists and tables go on with the answer that announced them.
					giving =
						answers[at] === true &&
						(lineGivesAnswer(line) ||
							(giving &&
								(!line.trim() || LISTED.test(line) || /:\s*$/.test(line))));
					const hide = (clause: string) => {
						const kept = withhold(clause, withoutGoals(clause, goal), FIGURES);
						return giving
							? withhold(
									kept,
									withoutPlaces(withoutGoals(kept, goal)),
									LOOSE_NUMBER,
								)
							: kept;
					};
					return namesBillingRead(line)
						? amountClauses(line)
								.map((clause, index) =>
									index % 2 === 0 && namesBillingRead(clause)
										? hide(clause)
										: clause,
								)
								.join("")
						: hide(line);
				})
				.join("\n"),
		)
		.join("");
}

const GOALS = new Set([
	"acceptanceContract",
	"acceptance_contract",
	"doneLooksLike",
	"successCriteria",
	"outcomeText",
]);

/**
 * Whether two texts are the same outcome. A run that began before its task was
 * cleaned up hands back the words it was given then.
 */
export const sameOutcome = (
	left: JsonValue | undefined,
	right: string | undefined,
) =>
	left === right ||
	(typeof left === "string" &&
		right !== undefined &&
		withoutQuotedAnswers(left, true) === withoutQuotedAnswers(right, true));

/**
 * The value without the figures of quoted billing answers, or itself when it
 * quotes none. A second pass changes nothing.
 */
export const withoutQuotedAnswers = <T extends JsonValue>(
	value: T,
	/** The value says what has to be reached, so limits in it are targets. */
	goal = false,
): T => {
	if (!goal && value && typeof value === "object" && !Array.isArray(value)) {
		const entries = Object.entries(value).map(
			([key, item]) =>
				[key, withoutQuotedAnswers(item as JsonValue, GOALS.has(key))] as const,
		);
		const record: JsonValue = entries.some(
			([key, item]) => item !== (value as Record<string, JsonValue>)[key],
		)
			? Object.fromEntries(entries)
			: value;
		// Rich text splits one sentence over several nodes.
		return withoutReadsIn(record, (text) => text, namesBillingRead) as T;
	}
	return withoutReadsIn(
		value,
		(text) => withoutAnswers(text, goal),
		namesBillingRead,
	) as T;
};
