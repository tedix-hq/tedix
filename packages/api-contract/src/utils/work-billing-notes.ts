import { BILLING_FIGURES_PATH } from "./billing-figure-tools";
import type { JsonValue } from "../schemas/common";
import {
	isPlainRecord,
	withoutBillingFigureText,
	withoutFigure,
} from "./work-billing-figures";

/**
 * Work notes are read by people without billing access, by agents and by
 * chats. These projections take billing figures out of what they read. They
 * never change the records that routing, admission and settlement use.
 */

const WITHHELD = `[see ${BILLING_FIGURES_PATH}]`;
const RECEIPT = "Runner choice: ";

const NUMBER = String.raw`\d[\d.,]*(?:\s?[kmb]\b)?`;
/** A count of credits is a billing figure wherever it appears. Tokens are not. */
const UNITS = new RegExp(String.raw`(?:[$€£]\s?)?${NUMBER}\s?credits?\b`, "gi");
const MONEY = new RegExp(
	String.raw`[$€£]\s?${NUMBER}|\b(?:usd|eur)\s?${NUMBER}|${NUMBER}\s?(?:usd|eur|dollars?|euros?)\b`,
	"gi",
);
/** Money in a customer's own notes stays: only a sentence about paying for agents counts. */
const MONEY_CONTEXT =
	/\b(?:allowances?|headroom|credits?|prepaid|balances?|quotas?|usage|tokens?|costs?|spend|spending|spent|billed|charged|runway|runners?|lanes?|attempts?|models?|providers?|left|remaining)\b/i;
const PERCENT = /\d[\d.,]*\s?(?:%|percent\b|(?:percentage )?points\b)/gi;
const PERCENT_CONTEXT =
	/\b(?:allowances?|headroom|credits?|quotas?|plan|weekly|pace|subscriptions?|(?:usage|session|plan) limits?|\d+[- ]?h(?:our)? window|balance)\b|(?:%|percent)\s(?:left|remaining|used|of (?:the |its |your )?(?:plan|budget|quota|limit))/i;
/** "balance: 12", "allowance 40 remaining": a reading without a unit. */
const LABELLED =
	/\b(allowance|credits?|balance|headroom|quota)(\s*(?:is|was|of|at|left|remaining|used|now|about)?\s*[:=~]?\s*)\d[\d.,]*(?![\w-])/gi;
const LABELLED_COST =
	/\b(costs?|spend|spent)(\s*(?:is|was|of|about)?\s*[:=~]?\s*)\d[\d.,]*(?=\s*(?:[;)\]}"']|$))/gi;
/** A figure inside JSON that was pasted into a note. */
const JSON_NUMBER = /"([A-Za-z_]+)"\s*:\s*"?-?\d[\d.eE+-]*%?"?/g;

function words(key: string): string[] {
	return key
		.replace(/([a-z\d])([A-Z])/g, "$1 $2")
		.toLowerCase()
		.split(/[^a-z]+/);
}

const FIGURE_WORDS = new Set([
	"allowance",
	"allowances",
	"balance",
	"billing",
	"charge",
	"charged",
	"charges",
	"cost",
	"costs",
	"credit",
	"credits",
	"eur",
	"headroom",
	"micros",
	"quota",
	"spend",
	"spending",
	"spent",
	"usd",
]);

function isFigureKey(key: string): boolean {
	const parts = words(key);
	// "planUsage" is a reading; "usage" alone holds token counts.
	if (parts.includes("usage") && parts.includes("plan")) return true;
	return (
		parts.some((part) => FIGURE_WORDS.has(part)) ||
		(parts.includes("percent") &&
			parts.some((part) => /^(?:used|left|remaining)$/.test(part)))
	);
}

function withoutFigures(sentence: string): string {
	// A note that was already projected must read the same again.
	const said = sentence.replaceAll(WITHHELD, "");
	let text = sentence
		.replace(JSON_NUMBER, (match, key: string) =>
			isFigureKey(key) || /^(?:used|left|remaining)/i.test(key)
				? `"${key}":"${WITHHELD}"`
				: match,
		)
		.replace(UNITS, WITHHELD);
	if (MONEY_CONTEXT.test(said)) text = text.replace(MONEY, WITHHELD);
	if (PERCENT_CONTEXT.test(said)) text = text.replace(PERCENT, WITHHELD);
	return text
		.replace(LABELLED, `$1$2${WITHHELD}`)
		.replace(LABELLED_COST, `$1$2${WITHHELD}`);
}

/** The parts of a routing receipt that say what was picked, not what it costs. */
function publicReceipt(json: string): string | null {
	let value: unknown;
	try {
		value = JSON.parse(json);
	} catch {
		// Older long receipts were cut off.
		return null;
	}
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const receipt = value as Record<string, unknown>;
	return JSON.stringify(
		publicWorkMetadata(
			Object.fromEntries(
				[
					"workVersion",
					"afterAttemptId",
					"at",
					"decider",
					"decisionId",
					"difficulty",
					"selected",
					"offered",
					"model",
					"chosenKey",
					"confidence",
					"selectionConfidence",
					"routingMode",
					"routeReason",
				].flatMap((key) =>
					receipt[key] === undefined ? [] : [[key, receipt[key]]],
				),
			),
		),
	);
}

/**
 * A routing note says which route was picked. Its explanation quotes plan and
 * credit readings in free text, so only the pick and the receipt's safe fields
 * remain. Returns null for any other text.
 */
export function publicRoutingNote(text: string): string | null {
	const lines = text.split("\n");
	const receiptLine = lines.find((line) => line.startsWith(RECEIPT.trimEnd()));
	const pick = /^(.{1,80}? chose .{1,300}?)(?:, \d+% likely)?(?:: |$)/.exec(
		lines[0] ?? "",
	);
	if (
		receiptLine === undefined &&
		!(pick && /^(?:Clef|Jev|Allowance pacing) chose .*?: /i.test(lines[0]!))
	)
		return null;
	const summary = pick
		? `${withoutFigures(pick[1]!).replace(/\.$/, "")}.`
		: `Route picked. Billing details are on ${BILLING_FIGURES_PATH}.`;
	const receipt =
		receiptLine === undefined
			? null
			: publicReceipt(receiptLine.slice(RECEIPT.length));
	return receipt ? `${summary}\n${RECEIPT}${receipt}` : summary;
}

/** A note as anyone may read it: billing figures replaced, the words kept. */
export function publicWorkText(text: string): string {
	if (!/\d/.test(text)) return text;
	const routing = publicRoutingNote(text);
	if (routing !== null) return routing;
	const result = withoutBillingFigureText(
		text
			.split(/(\n|(?<=[.;!?])\s+)/)
			.map((part) => (/\d/.test(part) ? withoutFigures(part) : part))
			.join(""),
	);
	// Long response fields have length limits, and a replacement can be longer.
	return result === text ? text : result.slice(0, Math.max(text.length, 150));
}

/**
 * What a person asked for: the runner follows it, and settlement compares it
 * word for word. Limits set on the task are part of that.
 */
const REQUEST_KEYS = [
	"acceptanceContract",
	"outcomeText",
	"successCriteria",
	"runnerLimits",
	"taskContract",
	"uri",
	"url",
];
const METADATA_REQUEST_KEYS = new Set(REQUEST_KEYS);
const RESPONSE_REQUEST_KEYS = new Set([
	...REQUEST_KEYS,
	"title",
	"workItemTitle",
	"description",
]);
/** Raw routing decisions: scored routes with prices, balances and pace. */
const DECISION_KEYS = new Set(["scoring", "clef"]);

function publicValue(value: unknown): unknown {
	if (typeof value === "string") return publicWorkText(value);
	if (Array.isArray(value)) return value.map(publicValue);
	return isPlainRecord(value) ? publicWorkMetadata(value) : value;
}

/** Work metadata is open JSON. Project copies, never the settlement input. */
export function publicWorkMetadata(
	input: Record<string, JsonValue>,
): Record<string, JsonValue>;
export function publicWorkMetadata(
	input: Record<string, unknown>,
): Record<string, unknown>;
export function publicWorkMetadata(
	input: Record<string, unknown>,
): Record<string, unknown> {
	return Object.fromEntries(
		Object.entries(input).flatMap(([key, value]) => {
			if (METADATA_REQUEST_KEYS.has(key)) return [[key, value]];
			if (DECISION_KEYS.has(key)) return [];
			// A yes or no, such as usageReported, is not a figure.
			if (isFigureKey(key) && typeof value !== "boolean") return [];
			// Also the names that only the runner's own records use.
			const kept = withoutFigure(key, value, publicValue);
			return kept === undefined || (kept === null && value !== null)
				? []
				: [[key, kept]];
		}),
	);
}

const OPEN_JSON_KEYS = new Set(["metadata", "payload", "runnerMetrics"]);

/** One Work response: every note and every open JSON record in it, at any depth. */
export function publicWorkResponse<T>(value: T): T;
export function publicWorkResponse(value: unknown): unknown {
	if (typeof value === "string") return publicWorkText(value);
	if (Array.isArray(value))
		return value.map((entry) => publicWorkResponse(entry));
	if (!isPlainRecord(value)) return value;
	return Object.fromEntries(
		Object.entries(value).flatMap(([key, entry]) => {
			if (RESPONSE_REQUEST_KEYS.has(key)) return [[key, entry]];
			if (OPEN_JSON_KEYS.has(key) && isPlainRecord(entry))
				return [[key, publicWorkMetadata(entry)]];
			const kept = withoutFigure(key, entry, publicWorkResponse);
			return kept === undefined ? [] : [[key, kept]];
		}),
	);
}
