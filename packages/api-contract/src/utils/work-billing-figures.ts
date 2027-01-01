import { isOwnedBehind } from "./billing-evidence";
import { isRecord } from "./is-record";

/**
 * Work runs, comments and routing answers without billing figures, for readers
 * without billing access and for agents.
 *
 * Billing figures are plan allowance readings, credit balances and what a run
 * cost or is expected to cost. Token counts, run times, models, success rates
 * and the limits a person set for a task are not: they stay.
 */

/** Set to null: every schema that requires one of these accepts null. */
const NULLED = new Set([
	"actualCostMicros",
	"costMicros",
	"costPerLandedItemUsd",
	"costPerLandedUsd",
	"costPerSuccessMicros",
	"costPerSuccessUsd",
	"costUsd",
	"estimatedCostUsd",
	"expectedCostMicros",
	"expectedCostPerLandedUsd",
	"expectedCostUsd",
	"failedCostMicros",
	"totalCostUsd",
]);

/** Left out: optional wherever a schema names them. */
const OMITTED = new Set([
	"costTypeSegments",
	"costVariance",
	"creditHold",
	"creditPool",
	"expectedOwnerQuestionCostUsd",
	"planUsageAtStart",
	"reportedCostUsd",
	"runnerCostMicros",
	"runnerPlanUsageAtStart",
	"runnerSubscription",
	"settledCharge",
	"subscriptionHeadroomBelowMargin",
	"subscriptionHeadroomSkipped",
]);

/** Words only a runner, the route picker or a cost alert writes next to a figure. */
const RUNNER_NOTE =
	/allowance pacing|runner choice: |(?:within|ahead of) (?:its |weekly )*pace|weekly pace|pace allows|near[- ]limit|\bpaced: |held: \w+ paced|\$[\d.,]+ per (?:run|attempt|landing|success)|cost per landed work|credits:? \$[\d.,]+ left|settled spend is \$|estimated cost (?:is \$|limit reached)|at the budget rate/i;

/**
 * Whether a line is about how Work was routed. A figure on another line of the
 * same note can belong to it: "Allowance pacing chose Codex." over a forecast.
 */
export const speaksOfRouting = (line: string): boolean =>
	RUNNER_NOTE.test(line) || /\b(?:clef|jev) chose\b/i.test(line);

const REMAINING = /\d% remaining/;
const RUN_AMOUNT =
	/(\bthe run cost\s*)\$\s?\d[\d.,]*(?<![.,])(?![\d,.]*\d)|(\bthe runner has\s*)\$\s?\d[\d.,]*(?<![.,])(?=\s+left\b)/gi;

const NUMBER = String.raw`\d[\d.,]*`;
const REPLACEMENTS: readonly (readonly [RegExp, string])[] = [
	// A success rate is not a billing figure: "78% expected", "82% of 40 results".
	[
		new RegExp(
			`${NUMBER}\\s?%(?! (?:expected|likely|success|of (?:\\d|the last)))`,
			"g",
		),
		"…%",
	],
	[new RegExp(`\\$\\s?${NUMBER}(?<![.,])`, "g"), "$…"],
	[new RegExp(`${NUMBER} points(?= for today|/hour)`, "g"), "… points"],
	[new RegExp(`(\\bforecast )${NUMBER}`, "g"), "$1…"],
	[new RegExp(`${NUMBER}(?= per run\\b| days short\\b)`, "g"), "…"],
	[new RegExp(`(\\bfloor in |\\bleft, about )${NUMBER}`, "g"), "$1…"],
	[/(\bresets )\d{4}-[\d-]+(?:T[\d:.]*Z?)?/g, "$1…"],
	// A runner cuts long notes, which can end one inside a figure.
	[
		new RegExp(
			`((?:pace|expiring|exhausted|stale): |% used, |…, |today, |per run, )${NUMBER}(?=[).\\s]|$)`,
			"g",
		),
		"$1…",
	],
];

const RUNNER_CHOICE = "Runner choice: ";
/** A figure in JSON that was cut and no longer parses. */
const JSON_FIGURE = /("\w*(?:Usd|Micros|Percent|balance)"\s*:\s*)-?[\d.]+/g;

function withoutNoteFigures(text: string): string {
	return REPLACEMENTS.reduce(
		(note, [pattern, replacement]) =>
			note.replace(pattern, (match, ...found) => {
				const at = found.find((part) => typeof part === "number") as number;
				// "98% of tests pass" beside a runner's reason stays.
				if (match.endsWith("%") && isOwnedBehind(note.slice(at + match.length)))
					return match;
				return replacement.replace("$1", () => String(found[0]));
			}),
		text.replace(JSON_FIGURE, "$1null"),
	);
}

/** A comment, summary or reason without the figures a runner's note quotes. */
export const withoutBillingFigureText = (text: string): string =>
	withoutNoteLines(
		text,
		(line) => RUNNER_NOTE.test(line) || REMAINING.test(line),
	);

/** The same for text whose other sentences were already judged one by one. */
export const withoutRunnerNoteFigures = (text: string): string =>
	withoutNoteLines(text, (line) => RUNNER_NOTE.test(line));

/** A runner writes its note on one line; the lines around it are not part of it. */
function withoutNoteLines(
	text: string,
	isRunnerNote: (line: string) => boolean,
): string {
	return text
		.split("\n")
		.map((line) => {
			if (!isRunnerNote(line)) return line.replace(RUN_AMOUNT, "$1$2$…");
			if (!line.startsWith(RUNNER_CHOICE)) return withoutNoteFigures(line);
			// Runners parse this line again, so it stays valid JSON.
			try {
				const choice: unknown = JSON.parse(line.slice(RUNNER_CHOICE.length));
				return RUNNER_CHOICE + JSON.stringify(withoutBillingFigures(choice));
			} catch {
				return withoutNoteFigures(line);
			}
		})
		.join("\n");
}

/** One field by its name: null, undefined to leave it out, or walked further. */
export function withoutFigure(
	key: string,
	value: unknown,
	walk: (value: unknown) => unknown = withoutBillingFigures,
): unknown {
	if (NULLED.has(key)) return null;
	if (OMITTED.has(key)) return undefined;
	if (isRecord(value)) {
		// The routing diagnostic requires both keys; a scored choice may omit them.
		if (key === "allowance" || key === "balance") {
			if ("freshness" in value) return null;
			if ("state" in value && "summary" in value) return undefined;
		}
		if (
			key === "subscription" &&
			("monthlyPriceUsd" in value || "window" in value)
		)
			return null;
		if (key === "runCost")
			return {
				...value,
				...("usd" in value && { usd: null }),
				...("totalUsd" in value && { totalUsd: null }),
			};
		if (key === "pricing" && "knownSubtotalUsd" in value) return null;
	}
	// The trend compares cost per success; its words give the direction away.
	if (key === "costPerSuccess" && typeof value === "string") return "unknown";
	return walk(value);
}

/** The same value, with every billing figure in its fields and notes left out. */
export function withoutBillingFigures<T>(value: T): T {
	if (typeof value === "string") return withoutBillingFigureText(value) as T;
	if (Array.isArray(value)) return value.map(withoutBillingFigures) as T;
	if (!isPlainRecord(value)) return value;
	const kept: Record<string, unknown> = {};
	for (const [key, entry] of Object.entries(value)) {
		const next = withoutFigure(key, entry);
		if (next !== undefined) kept[key] = next;
	}
	return kept as T;
}

/**
 * A Home run read without what its runs cost. Conversations and tool results
 * carry other people's data, so only the run's own cost fields change.
 */
export function withoutHomeRunCosts<T>(value: T): T {
	if (Array.isArray(value)) return value.map(withoutHomeRunCosts) as T;
	if (!isPlainRecord(value)) return value;
	const kept: Record<string, unknown> = {};
	for (const [key, entry] of Object.entries(value)) {
		if (key === "settledCharge") continue;
		kept[key] =
			key === "usage" && isRecord(entry) && "costUsd" in entry
				? {
						...entry,
						costUsd: null,
						...("pricing" in entry && { pricing: null }),
					}
				: withoutHomeRunCosts(entry);
	}
	return kept as T;
}

/** Dates, streams and other class instances pass through untouched. */
export function isPlainRecord(
	value: unknown,
): value is Record<string, unknown> {
	if (!isRecord(value)) return false;
	const prototype: unknown = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}
