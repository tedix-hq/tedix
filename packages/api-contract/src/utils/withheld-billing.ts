/**
 * Takes billing figures out of answers saved before agents lost access to
 * them. Callers keep the original row in a table nothing serves.
 */
import type { JsonValue } from "../schemas/common";
import {
	BILLING_FIGURE_TOOLS,
	BILLING_FIGURES_PATH,
} from "./billing-figure-tools";
import { isPlainRecord, withoutFigure } from "./work-billing-figures";
import {
	publicWorkField,
	publicWorkList,
	publicWorkText,
	withoutWorkFigures,
} from "./work-billing-notes";

export const WITHHELD_ANSWER = `This answer used billing figures, so it is no longer shown in the chat. People with billing access can see them on [Usage](${BILLING_FIGURES_PATH}).`;

/** Before this time nothing wrote the notices that stand in for a figure. */
export const NOTICES_SINCE = "2026-12-25T21:49:13";
export const WITHHELD_NOTICES = [
	"billing figures, so it is no longer shown",
	`[see ${BILLING_FIGURES_PATH}]`,
	"is withheld because it could contain billing figures",
];

/**
 * Agents get no billing answers or routing receipts any more, and by this time
 * their chats and notes were clean. What they wrote later cannot repeat a
 * figure, so an amount or a share in it is an ordinary one. Without this end a
 * check of chats in use would find new ones each time. A quoted answer goes
 * whenever it was written: the count of every store looks for those.
 */
export const REPEATS_UNTIL = "2026-12-26T22:00:00";

/** Whether a saved text had figures taken out after it was first saved. */
export const wasWithheld = (text: string, createdAt: string): boolean =>
	createdAt.replace(" ", "T") < NOTICES_SINCE &&
	WITHHELD_NOTICES.some((notice) => text.includes(notice));

/** A share, an amount of money, or a count of credits or tokens. */
export const BILLING_FIGURE =
	/\d\s?%|[$€£]\s?\d|\b(?:USD|EUR)\s?\d|\d\s?(?:[KMB]\s?)?(?:USD|EUR|credits?|tokens?)\b/i;

/** The same figure in a JSON result, where the unit is in the field's name. */
const NAMED_FIGURE =
	/(?:usd|eur|credits?|cents|amount|spen[dt]|cost|balance|percent)[a-z_]*[\\"']*\s?[:=]\s?[\\"']*-?\d/i;

export function holdsBillingFigure(text: string): boolean {
	return BILLING_FIGURE.test(text) || NAMED_FIGURE.test(text);
}

const READ_NAMES = `(?:${BILLING_FIGURE_TOOLS.join("|")})(?![a-z_])`;
const READ = new RegExp(READ_NAMES);
const WITHHELD_QUOTE = `This text quoted billing figures, so it is no longer shown. People with billing access can see them on [Usage](${BILLING_FIGURES_PATH}).`;

/** How long a cut result was, in the notice that says it was cut. */
const CUT_LENGTH = /~[\d,.]+ tokens \(limit [\d,.]+\)/g;

const quotesRead = (text: string) =>
	READ.test(text) && BILLING_FIGURE.test(text.replace(CUT_LENGTH, ""));

/** Text of one run of rich-text nodes, or of one table row. */
function lineOf(items: JsonValue[]): string | null {
	const texts = items.map((item) =>
		typeof item === "string"
			? item
			: isPlainRecord(item) && typeof item.text === "string"
				? item.text
				: null,
	);
	return texts.every((text) => text !== null) ? texts.join(" ") : null;
}

const withoutQuotingLines = (text: string) =>
	text
		.split("\n")
		.map((line) => (quotesRead(line) ? WITHHELD_QUOTE : line))
		.join("\n");

/**
 * Notes and documents, where a person or an agent wrote down what a billing
 * read returned: a line that names the read and holds a figure is replaced.
 */
export const withoutQuotedReads = <T extends JsonValue>(value: T): T =>
	withoutReadsIn(value, withoutQuotingLines, quotesRead) as T;

export const namesBillingRead = (text: string): boolean => READ.test(text);

/** Walks saved JSON, also JSON kept as text; `clean` gets each text that holds. */
export function withoutReadsIn(
	value: JsonValue,
	clean: (text: string) => string,
	holds: (text: string) => boolean,
	keep?: (key: string, value: JsonValue) => boolean,
): JsonValue {
	if (typeof value === "string") {
		if (!holds(value)) return value;
		if (/^\s*[[{]/.test(value))
			try {
				const parsed = JSON.parse(value) as JsonValue;
				const next = withoutReadsIn(parsed, clean, holds, keep);
				return next === parsed ? value : JSON.stringify(next);
			} catch {
				// Not JSON after all: treat it as text.
			}
		return clean(value);
	}
	if (Array.isArray(value)) {
		const next = value.map((item) => {
			// A table row, whose first cell may name the read.
			if (!Array.isArray(item) || !quotesRead(lineOf(item) ?? ""))
				return withoutReadsIn(item, clean, holds, keep);
			return item.map((cell) =>
				BILLING_FIGURE.test(JSON.stringify(cell)) ? WITHHELD_QUOTE : cell,
			);
		});
		return next.some((item, index) => item !== value[index]) ? next : value;
	}
	if (value && typeof value === "object") {
		// One paragraph of rich text is split into nodes by its formatting.
		if (
			Array.isArray(value.content) &&
			value.content.length > 0 &&
			quotesRead(lineOf(value.content) ?? "")
		)
			return { ...value, content: [{ type: "text", text: WITHHELD_QUOTE }] };
		const entries = Object.entries(value).map(
			([key, item]) =>
				[
					key,
					keep?.(key, item) ? item : withoutReadsIn(item, clean, holds, keep),
				] as const,
		);
		return entries.some(([key, item]) => item !== value[key])
			? Object.fromEntries(entries)
			: value;
	}
	return value;
}

/** A read taken from its group in code: `billing.get_org_usage`. */
const READ_IN_CODE = new RegExp(`(?:\\w\\.|\\[\\\\?["'])${READ_NAMES}`);
/** Looking a read up returns its description, never its figures. */
const LOOKUP = /(?:describe|search\w*)\s*\([^)]*\)/g;

/** Whether a stored tool call used a billing read, by name or in its code. */
export function callsBillingRead(call: {
	name?: unknown;
	arguments?: unknown;
}): boolean {
	const name = typeof call.name === "string" ? call.name : "";
	if (/search_tools$|describe/.test(name)) return false;
	const input = JSON.stringify(call.arguments ?? null);
	return (
		READ.test(name) ||
		(name.endsWith("call_tool") && READ.test(input)) ||
		READ_IN_CODE.test(input.replace(LOOKUP, ""))
	);
}

/** The value with every string that holds a figure replaced, or itself. */
export function withholdBillingFigures<T extends JsonValue | undefined>(
	value: T,
	withheld?: (text: string) => string,
): T;
export function withholdBillingFigures(
	value: JsonValue | undefined,
	withheld: (text: string) => string = () => WITHHELD_ANSWER,
): JsonValue | undefined {
	if (typeof value === "string")
		return holdsBillingFigure(value) ? withheld(value) : value;
	if (Array.isArray(value)) {
		const next = value.map((item) => withholdBillingFigures(item, withheld));
		return next.some((item, index) => item !== value[index]) ? next : value;
	}
	if (value && typeof value === "object") {
		const entries = Object.entries(value).map(
			([key, item]) => [key, withholdBillingFigures(item, withheld)] as const,
		);
		return entries.some(([key, item]) => item !== value[key])
			? Object.fromEntries(entries)
			: value;
	}
	return value;
}

/**
 * Work and Home answers mix figures with status, so a call of those tools says
 * nothing. The old routing receipt or run cost inside the result does.
 */
export const ROUTING_RECEIPT_MARKERS = [
	"Runner choice:",
	"Allowance pacing chose",
	"expectedCostUsd",
	"estimatedCostUsd",
	"remainingUsd",
	"settledCharge",
];

/**
 * What a Work or Home answer contains, under whatever tool name it was read. A
 * note in it can quote a plan reading in plain words, without a receipt.
 */
export const WORK_ANSWER_MARKERS = [
	...ROUTING_RECEIPT_MARKERS,
	"workItemId",
	"work_item",
	"work_comment",
	"attempt_report",
	"dispatch_note",
	"dispatch_reason",
	"external_agent_run",
	"/work/items/",
	// Any tool can return a text in which someone quoted a billing read.
	...BILLING_FIGURE_TOOLS,
];

/** Whether a saved answer quotes a billing figure, from Work, Home or a text. */
export function holdsRoutingFigures(text: string): boolean {
	if (ROUTING_RECEIPT_MARKERS.some((marker) => text.includes(marker)))
		return true;
	if (withoutQuotedReads(text) !== text) return true;
	return (
		WORK_ANSWER_MARKERS.some((marker) => text.includes(marker)) &&
		withoutWorkFigures(text) !== text
	);
}

/** A saved Work or Home answer, without the figures in its notes and fields. */
export const withoutWorkAnswerFigures = <T extends JsonValue | undefined>(
	value: T,
): T => {
	const next = withoutWorkFigures(withoutRoutingFigures(value));
	return next === undefined ? next : withoutQuotedReads(next);
};

/**
 * A saved Work or Home answer as those reads return it now: status kept,
 * balances, plan readings and run costs out. Tools save results as JSON text
 * inside JSON, so text that parses is walked too. Returns the same value when
 * nothing changes.
 */
export function withoutRoutingFigures<T extends JsonValue | undefined>(
	value: T,
): T {
	const next = cleaned(value);
	return JSON.stringify(next) === JSON.stringify(value) ? value : (next as T);
}

function cleaned(value: unknown): unknown {
	if (typeof value === "string") {
		if (!/^\s*[[{]/.test(value)) return publicWorkText(value);
		let parsed: unknown;
		try {
			parsed = JSON.parse(value);
		} catch {
			return publicWorkText(value);
		}
		const next = JSON.stringify(cleaned(parsed));
		return next === JSON.stringify(parsed) ? value : next;
	}
	if (Array.isArray(value)) return publicWorkList(value, cleaned);
	if (!isPlainRecord(value)) return value;
	return Object.fromEntries(
		Object.entries(value).flatMap(([key, entry]) => {
			if (/(?:usd|micros)$/i.test(key) && typeof entry === "number") return [];
			const kept = withoutFigure(key, entry, () =>
				publicWorkField(value, key, cleaned),
			);
			return kept === undefined ? [] : [[key, kept]];
		}),
	);
}
