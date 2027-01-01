import {
	BILLING_FIGURE_TOOLS,
	BILLING_FIGURES_PATH,
} from "./billing-figure-tools";
import { namesNothingElse } from "./billing-evidence";

const WITHHELD = `[see ${BILLING_FIGURES_PATH}]`;

export const NUMBER = String.raw`\d[\d.,]*(?<![.,])(?:\s?[kmb]\b)?`;
export const MONEY = new RegExp(
	String.raw`[$€£]\s?${NUMBER}|\b(?:usd|eur)\s?${NUMBER}|${NUMBER}\s?(?:usd|eur|dollars?|euros?)\b`,
	"gi",
);
export const READ_FIGURE = new RegExp(
	String.raw`${MONEY.source}|${NUMBER}\s?(?:%|percent\b|credits?\b|tokens?\b)`,
	"gi",
);
const FIGURE_OR_WITHHELD = new RegExp(
	String.raw`${READ_FIGURE.source}|\[see /usage\]`,
	"gi",
);
const CONJUNCTION =
	"and|or|but|while|whereas|so|plus|minus|versus|as well as|including|excluding";
const AMOUNT_BOUNDARY = new RegExp(
	String.raw`([,.!?;]\s+(?:(?:${CONJUNCTION})\s+)?|\s+[–—]\s+|\s+\((?=[a-z][^)]*(?:${FIGURE_OR_WITHHELD.source}))|\s+(?:${CONJUNCTION})\s+)`,
	"i",
);
const LIST_JOIN =
	/^(?:,\s*)?(?:and|or|plus|minus|as well as|including|excluding)?$/i;
const AMOUNT_QUALIFIERS =
	/\b(?:fees?|charges?|invoices?|payments?|net|gross|due|too (?:many|much)|input|output|tokens?|tax(?:es)?|up ?front|annual(?:ly)?|yearly)\b/gi;

/** A fragment without a subject can continue a list of readings. */
function unassignedAmount(text: string): boolean {
	return namesNothingElse(
		text.replace(FIGURE_OR_WITHHELD, " ").replace(AMOUNT_QUALIFIERS, " "),
	);
}

/** Visit each part with its own billing source, or the source of its list. */
function mapBillingAmountClauses(
	text: string,
	namesSource: (clause: string) => boolean,
	map: (clause: string, billed: boolean, unassigned: boolean) => string,
): string {
	let billed = false;
	return text
		.split(AMOUNT_BOUNDARY)
		.map((part, index, parts) => {
			let kept = part;
			if (index % 2 === 0) {
				const unassigned = unassignedAmount(part);
				billed =
					namesSource(part) ||
					(billed && LIST_JOIN.test(parts[index - 1]!.trim()) && unassigned);
				kept = map(part, billed, unassigned);
			}
			return kept;
		})
		.join("");
}

const AMOUNT = String.raw`-?(?:(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?|\.\d+)(?:[ \t]?[kmb]\b)?`;
const FIGURE_NUMBER = new RegExp(AMOUNT, "i");
const comparableFigure = (text: string) => {
	const value = FIGURE_NUMBER.exec(text)?.[0]
		.replace(/[ ,\t]/g, "")
		.toLowerCase();
	return value?.replace(/\.0+(?=[kmb]?$)|(?<=\.\d*)0+(?=[kmb]?$)/g, "");
};

const FIGURE = new RegExp(
	String.raw`(?<!\w)(?:[$€£]|(?:USD|EUR)\b)[ \t]*${AMOUNT}(?!\w)|(?<![\w.])${AMOUNT}(?![\w]|\.\d)(?:[ \t]*(?:%|(?:USD|EUR|dollars?|euros?|percent|credits?|tokens?)\b))?`,
	"gi",
);

/** Withhold only values found in the completed billing reads of this run. */
export function publicCapturedWorkResult(
	text: string,
	billingReadResults: readonly unknown[],
): string {
	const figures = new Set<string>();
	const collect = (value: unknown) => {
		if (value && typeof value === "object") {
			Object.values(value).forEach(collect);
		} else if (typeof value === "number" || typeof value === "string") {
			for (const match of String(value).matchAll(FIGURE)) {
				const figure = comparableFigure(match[0]);
				if (figure !== undefined) figures.add(figure);
			}
		}
	};
	billingReadResults.forEach(collect);
	const redact = (value: string) =>
		value.replace(FIGURE, (match) =>
			figures.has(comparableFigure(match) ?? "") ? WITHHELD : match,
		);
	if (!figures.size) return text;
	// Keep JSON results parseable, including numeric leaves.
	const json =
		/^([ \t]*(?:```json[ \t]*\n)?)([\[{][\s\S]*[\]}])(\s*(?:```)?\s*)$/i.exec(
			text,
		);
	if (json) {
		try {
			const parsed: unknown = JSON.parse(json[2]!);
			const visit = (value: unknown): unknown => {
				if (typeof value === "string") return redact(value);
				if (typeof value === "number")
					return figures.has(comparableFigure(String(value)) ?? "")
						? WITHHELD
						: value;
				if (Array.isArray(value)) return value.map(visit);
				if (value && typeof value === "object")
					return Object.fromEntries(
						Object.entries(value).map(([key, item]) => [key, visit(item)]),
					);
				return value;
			};
			const kept = JSON.stringify(visit(parsed));
			return kept === JSON.stringify(parsed) ? text : json[1] + kept + json[3];
		} catch {
			// An incomplete result is still readable as text.
		}
	}
	return redact(text);
}

/** What else a read counts: "812 calls", "31 of 40", "31/40". */
const COUNT = String.raw`${NUMBER}\s?(?:of|/)\s?${NUMBER}|${NUMBER}\s?(?:(?:unpriced|failed|settled|expired|paid|open)\s)?(?:calls?|runs?|invoices?|attempts?|input|output)\b`;
const COUNTS = new RegExp(COUNT, "gi");
const READ = new RegExp(
	`(?:^|[^a-z0-9_]|__)(?:${BILLING_FIGURE_TOOLS.join("|")})(?![a-z0-9_])`,
	"i",
);
export const namesBillingRead = (text: string): boolean => READ.test(text);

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
	String.raw`(?:\b(?:under|below|fewer than|less than|more than|over|above|at most|at least|no more than|within|up to|cap(?: of)?|limit(?: of)?|target(?: of)?)|[<>≤≥]=?)\s*(?:${READ_FIGURE.source}|${NUMBER})`,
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
const givesAnswer = (line: string, goal: boolean, reported: boolean) => {
	const readings = withoutGoals(line, goal);
	return (
		readings.search(READ_FIGURE) >= 0 ||
		withoutPlaces(readings).search(reported ? LOOSE_NUMBER : COUNTS) >= 0
	);
};

/** Replaces what the pattern finds in `readable`, which is as long as `text`. */
function withhold(
	text: string,
	readable: string,
	pattern: RegExp,
	hide: (figure: string) => boolean,
): string {
	let next = "";
	let at = 0;
	for (const match of readable.matchAll(pattern)) {
		if (!hide(match[0])) continue;
		next += text.slice(at, match.index) + WITHHELD;
		at = match.index + match[0].length;
	}
	return next + text.slice(at);
}

const LIST_ITEM = /^\s*(?:[-*+•]|\d+[.)])\s+/;
const TABLE_OR_JSON = /^\s*[|{[]/;
const FENCE = /^\s*```/;
const REFERS_BACK = /^\s*(?:that|this|it|those|these) (?:is|are|was|were)\b/i;
const REPORTS_VALUE =
	/\b(?:returned|reported|gave|show(?:ed|s)|read back)\b|:\s*(?=\d)/i;

/** Withhold the figures of a named read and the list or table it introduces. */
export function withoutQuotedBillingText(text: string, goal = false): string {
	if (!namesBillingRead(text)) return text;
	const quotedFigures = new Set<string>();
	const remember = (figure: string) => {
		const number = comparableFigure(figure);
		if (number !== undefined) quotedFigures.add(number);
		return true;
	};
	const hideAnswer = (clause: string) => {
		const kept = withhold(
			clause,
			withoutGoals(clause, goal),
			READ_FIGURE,
			remember,
		);
		return withhold(
			kept,
			withoutPlaces(withoutGoals(kept, goal)),
			LOOSE_NUMBER,
			remember,
		);
	};
	let list = false;
	let fenced = false;
	return text
		.split("\n")
		.map((line) => {
			if (namesBillingRead(line)) {
				let reported = false;
				return mapBillingAmountClauses(
					line,
					namesBillingRead,
					(clause, billed) => {
						if (namesBillingRead(clause)) reported = REPORTS_VALUE.test(clause);
						const givesFigures = billed && givesAnswer(clause, goal, reported);
						list =
							billed &&
							(givesFigures ||
								clause.includes(WITHHELD) ||
								/:\s*$/.test(clause));
						return givesFigures ? hideAnswer(clause) : clause;
					},
				);
			}
			if (!line.trim()) return line;
			if (list && FENCE.test(line)) {
				fenced = !fenced;
				list = fenced;
				return line;
			}
			if (fenced || (list && TABLE_OR_JSON.test(line))) return hideAnswer(line);
			if (list && LIST_ITEM.test(line)) {
				return mapBillingAmountClauses(
					line,
					() => false,
					(clause, _billed, unassigned) => {
						list &&= unassigned;
						return list ? hideAnswer(clause) : clause;
					},
				);
			}
			list = false;
			if (!REFERS_BACK.test(line) || !quotedFigures.size) return line;
			return mapBillingAmountClauses(
				line,
				() => false,
				(clause, _billed, unassigned) =>
					unassigned
						? withhold(
								clause,
								withoutGoals(clause, goal),
								READ_FIGURE,
								(figure) => quotedFigures.has(comparableFigure(figure) ?? ""),
							)
						: clause,
			);
		})
		.join("\n");
}
