import { BILLING_FIGURES_PATH } from "./billing-figure-tools";
import type { JsonValue } from "../schemas/common";
import {
	CUT_TEXT,
	plainLabel,
	withoutSplitEntries,
	withoutSplitReadings,
} from "./split-billing-readings";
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
	/\b(?:allowances?|headroom|credits?|quotas?|plan|weekly|pace|subscriptions?|(?:usage|session|plan) limits?|\d+[- ]?h(?:our)? window|balance)\b|(?:%|percent)\s(?:is |are |still )?(?:left|remaining|used|of (?:the |its |your )?(?:plan|budget|quota|limit))|(?<!\b(?:cpu|gpu|memory|ram|heap|disk|storage)\s)\b(?:usage\b|used\s(?:(?:about|only|up to|over)\s)?\d[\d.,]*\s?(?:%|percent\b))/i;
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
	const said = plainLabel(sentence.replaceAll(WITHHELD, ""));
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

/** One text, with figures whose label is on another line taken out first. */
const splitText = (text: string) =>
	withoutSplitReadings(text, withoutFigures, WITHHELD);
/** The same for JSON that was cut: a label counts only inside its own text. */
const splitCutText = (json: string) =>
	splitText(
		json
			.replace(/":\s*"/g, (start) => `${start}${CUT_TEXT}\n`)
			.replace(/"(?=\s*[,}\]])/g, `\n${CUT_TEXT}"`),
	)
		.replaceAll(`${CUT_TEXT}\n`, "")
		.replaceAll(`\n${CUT_TEXT}`, "");
/** One list or record, with figures whose label is a separate entry taken out. */
export const withoutSplitWorkFigures = <T>(value: T, numbers = true): T =>
	withoutSplitEntries(value, withoutFigures, WITHHELD, numbers);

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
		splitText(text)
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
	if (Array.isArray(value))
		return withoutSplitWorkFigures(value).map(publicValue);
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
		Object.entries(withoutSplitWorkFigures(input)).flatMap(([key, value]) => {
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
		return withoutSplitWorkFigures(value, false).map((entry) =>
			publicWorkResponse(entry),
		);
	if (!isPlainRecord(value)) return value;
	return Object.fromEntries(
		Object.entries(withoutSplitWorkFigures(value, false)).flatMap(
			([key, entry]) => {
				if (RESPONSE_REQUEST_KEYS.has(key)) return [[key, entry]];
				if (OPEN_JSON_KEYS.has(key) && isPlainRecord(entry))
					return [[key, publicWorkMetadata(entry)]];
				const kept = withoutFigure(key, entry, publicWorkResponse);
				return kept === undefined ? [] : [[key, kept]];
			},
		),
	);
}

/**
 * The same response for a signed-in person with billing access. Amounts stay
 * in the fields that hold them. Notes lose any figure they quote, as for
 * everyone else, because people copy notes to readers without that access.
 */
export function workResponseWithFigures<T>(value: T): T;
export function workResponseWithFigures(value: unknown): unknown {
	if (typeof value === "string") return publicWorkText(value);
	if (Array.isArray(value))
		return withoutSplitWorkFigures(value, false).map((entry) =>
			workResponseWithFigures(entry),
		);
	if (!isPlainRecord(value)) return value;
	return Object.fromEntries(
		Object.entries(withoutSplitWorkFigures(value, false)).map(
			([key, entry]) => [
				key,
				RESPONSE_REQUEST_KEYS.has(key) ||
				DECISION_KEYS.has(key) ||
				isFigureKey(key)
					? entry
					: workResponseWithFigures(entry),
			],
		),
	);
}

const CUT_JSON_ESCAPE = /\\+(["n])/g;
/** A number that stands alone: not part of a model name, version or time taken. */
const LOOSE_NUMBER = /(?<![\w./-])\d[\d.,]*(?!\s?ms\b|[\w.,-]|% likely)/;
/** "Clef chose <route>: <why>": only older notes give the why. */
const EXPLAINED_PICK = /^(.{1,80}?) chose [^:]{1,300}: (.+)$/;
const DECIDER = /^(?:Clef|Jev|Allowance pacing)$/i;
const DECISION_FIELD = /"(?:scoring|clef)"\s*:\s*[{[]/;

function savedReceipt(line: string): string {
	const json = line.slice(RECEIPT.length);
	let receipt: unknown;
	try {
		receipt = JSON.parse(json);
	} catch {
		// A cut receipt holds a reading only if its fields or words show one.
		const figures = json.startsWith("{")
			? DECISION_FIELD.test(json) || savedLine(json) !== json
			: LOOSE_NUMBER.test(json);
		return figures ? `${RECEIPT}${WITHHELD}` : line;
	}
	const kept = withoutWorkFigures(receipt);
	return kept === receipt ? line : RECEIPT + JSON.stringify(kept);
}

function savedLine(line: string, next?: string): string {
	if (!/\d/.test(line)) return line;
	if (line.startsWith(RECEIPT)) return savedReceipt(line);
	if (/^\s*[[{]/.test(line)) {
		try {
			const parsed: unknown = JSON.parse(line);
			const kept = withoutWorkFigures(parsed);
			return kept === parsed ? line : JSON.stringify(kept);
		} catch {
			// Cut JSON is read as text.
		}
	}
	const [, decider, why] = EXPLAINED_PICK.exec(line) ?? [];
	if (
		why &&
		LOOSE_NUMBER.test(why) &&
		(next?.startsWith(RECEIPT) || DECIDER.test(decider!))
	)
		return publicRoutingNote(`${line}\n${RECEIPT}`) ?? line;
	return withoutBillingFigureText(
		line
			.split(/((?<=[.;!?])\s+)/)
			.map((part) => (/\d/.test(part) ? withoutFigures(part) : part))
			.join(""),
	);
}

function savedText(text: string): string {
	if (!/\d/.test(text)) return text;
	if (/^\s*[[{]/.test(text)) {
		try {
			const parsed: unknown = JSON.parse(text);
			const kept = withoutWorkFigures(parsed);
			return kept === parsed ? text : JSON.stringify(kept);
		} catch {
			// Several lines, or JSON that was cut to a length.
		}
	}
	const cut = /^\s*(?:\{\s*"|\[\s*["[{])/.test(text);
	const project = (value: string) =>
		(cut ? splitCutText(value) : splitText(value))
			.split("\n")
			.map((line, at, lines) => savedLine(line, lines[at + 1]))
			.join("\n");
	// A note inside cut JSON still has its quotes and line breaks escaped.
	const plain = text.replace(CUT_JSON_ESCAPE, (_match, char: string) =>
		char === "n" ? "\n" : char,
	);
	const kept = project(plain);
	return kept === plain ? text : kept;
}

/** A limit someone set is not a reading. */
const LIMIT_KEY = /^(?:max|min|limit)|Limit$/;

/**
 * A Work answer, note or report as a chat may save it, without billing figures.
 * Returns the same value when it holds none, so a caller can tell a saved
 * figure from a routing receipt that only names the pick. Works on parsed
 * JSON, JSON kept as text, fenced text and text that was cut.
 */
export function withoutWorkFigures<T>(value: T): T;
export function withoutWorkFigures(value: unknown): unknown {
	if (typeof value === "string") return savedText(value);
	if (Array.isArray(value)) {
		const next = withoutSplitWorkFigures(value).map((entry) =>
			withoutWorkFigures(entry),
		);
		return next.some((entry, at) => entry !== value[at]) ? next : value;
	}
	if (!isPlainRecord(value)) return value;
	const joined = withoutSplitWorkFigures(value);
	let changed = joined !== value;
	const next: Record<string, unknown> = {};
	for (const [key, entry] of Object.entries(joined)) {
		const request =
			METADATA_REQUEST_KEYS.has(key) ||
			key === "title" ||
			key === "workItemTitle" ||
			LIMIT_KEY.test(key);
		const holdsNumber =
			!request &&
			typeof entry !== "boolean" &&
			/\d/.test(JSON.stringify(entry) ?? "");
		if (!holdsNumber) {
			next[key] = entry;
			continue;
		}
		// Token counts sit beside a run's cost, so only its amounts go.
		const field = withoutFigure(key, entry, (same) => same);
		const kept =
			key !== "runCost" && (DECISION_KEYS.has(key) || isFigureKey(key))
				? undefined
				: withoutWorkFigures(
						JSON.stringify(field) === JSON.stringify(entry) ? entry : field,
					);
		if (kept !== entry) changed = true;
		if (kept !== undefined) next[key] = kept;
	}
	return changed ? next : value;
}
