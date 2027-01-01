/**
 * Run files and run events as people without billing access and agents read
 * them. A step or a tool saves whatever it got back, and that can quote a Work
 * note with a balance, a charge or what a model cost. The saved row stays as it
 * is; only the answer to this reader changes.
 */
import { isCustomers } from "./billing-evidence";
import { BILLING_FIGURES_PATH } from "./billing-figure-tools";
import { WORK_ANSWER_MARKERS } from "./withheld-billing";
import { isPlainRecord, withoutHomeRunCosts } from "./work-billing-figures";
import {
	isStoredWorkResultText,
	withoutWorkFigures,
} from "./work-billing-notes";

const WITHHELD = `[see ${BILLING_FIGURES_PATH}]`;

const NUMBER = String.raw`\d[\d.,]*(?<![.,])`;
const MONEY = String.raw`[$€£]\s?${NUMBER}(?:\s?[kmb]\b)?|\b(?:usd|eur)\s?${NUMBER}|${NUMBER}\s?(?:[kmb]\s?)?(?:usd|eur|euros?|dollars?|credits?)\b`;
/** With the public price list, how much a model read gives away what it cost. */
const VOLUME = String.raw`${NUMBER}\s?(?:[kmb]\s?)?(?:(?:successful|failed|cached|uncached)\s)?(?:calls?|input|output|tokens?)\b`;
const AMOUNTS = new RegExp(`${MONEY}|${VOLUME}`, "gi");
/** "1.2M input/$0.40" is a model's cost, also without a word that says so. */
const MODEL_COST = new RegExp(
	String.raw`${NUMBER}\s?(?:[kmb]\s?)?(?:input|output|tokens?)\b[^\n]{0,40}(?:${MONEY})`,
	"i",
);

/** A figure's own name in Tedix records. "cost" or "balance" can be a customer's. */
const OWN_KEY =
	/credits|credit_?(?:balance|pool|hold|limit)|allowance|micros|plan_?usage|settled_?charge|run_?cost|cost_?(?:usd|per)|remaining_?usd/i;

/** Encoded files hold no notes, and are too long to search for one. */
const isEncoded = (text: string) => text.length > 5_000 && !/\s/.test(text);

const withoutAmounts = (text: string) => text.replace(AMOUNTS, WITHHELD);

/** A line that quotes one figure loses other amounts that explain it. */
function withoutLineAmounts(
	before: string,
	after: string,
	redact = withoutAmounts,
): string {
	const saved = before.split("\n");
	const kept = after.split("\n");
	// Rewritten as a whole, so its lines cannot be compared.
	if (saved.length !== kept.length) return redact(after);
	return kept
		.map((line, at) =>
			line !== saved[at] || MODEL_COST.test(line) ? redact(line) : line,
		)
		.join("\n");
}

function parsed(text: string): unknown {
	if (!/^\s*[[{]/.test(text)) return undefined;
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

/** Puts a notice where the Work filter took a figure out. */
function withNotices(
	before: unknown,
	after: unknown,
	isWork: boolean,
): unknown {
	if (typeof before === "string") {
		if (isEncoded(before) && parsed(before) === undefined) return before;
		const json = parsed(before);
		if (json !== undefined && typeof after === "string") {
			const next = withNotices(json, parsed(after) ?? json, isWork);
			return next === json ? before : JSON.stringify(next);
		}
		return withoutLineAmounts(
			before,
			typeof after === "string" ? after : WITHHELD,
		);
	}
	if (Array.isArray(before)) {
		const cleaned =
			Array.isArray(after) && after.length === before.length ? after : before;
		const next = before.map((item, at) =>
			withNotices(item, cleaned[at], isWork),
		);
		return next.some((item, at) => item !== before[at]) ? next : before;
	}
	if (!isPlainRecord(before)) return before === after ? before : WITHHELD;
	const cleaned = isPlainRecord(after) ? after : before;
	const entries = Object.entries(before).map(([key, item]) => {
		if (
			isWork &&
			typeof item === "string" &&
			isStoredWorkResultText(key, item)
		) {
			const summary = withoutLineAmounts(
				item,
				withoutWorkFigures(item),
				(line) =>
					line
						.split(/((?<=[.!?;])\s+)/)
						.map((part) => (isCustomers(part) ? part : withoutAmounts(part)))
						.join(""),
			);
			return [key, summary] as const;
		}
		const kept = cleaned[key];
		if (kept !== undefined && (kept !== null || item === null))
			return [key, withNotices(item, kept, isWork)] as const;
		if (item === undefined || item === null) return [key, item] as const;
		return [
			key,
			isWork || OWN_KEY.test(key)
				? WITHHELD
				: withNotices(item, withoutWorkFigures(item), isWork),
		] as const;
	});
	return entries.some(([key, item]) => item !== before[key])
		? Object.fromEntries(entries)
		: before;
}

/**
 * What a step, a tool or an agent returned, without billing figures. Returns
 * the same value when it quotes none.
 */
export function withoutRunFigures<T>(value: T): T;
export function withoutRunFigures(value: unknown): unknown {
	const text = typeof value === "string" ? value : JSON.stringify(value);
	if (!text || !/\d/.test(text)) return value;
	return withNotices(
		value,
		withoutWorkFigures(value),
		WORK_ANSWER_MARKERS.some((marker) => text.includes(marker)),
	);
}

/** The fields of a run read that hold what a step, a tool or an agent returned. */
const RETURNED = new Set([
	"content",
	"data",
	"delta",
	"engine",
	"error",
	"payload",
	"preview",
	"result",
	"resultSummary",
]);

/**
 * The answer of a run read without billing figures. Names, paths, times and
 * inputs stay. `live` is for the stream a Home chat follows. It keeps chat text,
 * which a chat withholds in its own store, and approval receipts, because
 * whoever resumes a run sends back a digest of exactly those rows.
 */
export function runReadWithoutFigures<T>(value: T, live: boolean): T;
export function runReadWithoutFigures(value: unknown, live: boolean): unknown {
	if (Array.isArray(value))
		return value.map((item) => runReadWithoutFigures(item, live));
	if (!isPlainRecord(value)) return value;
	const isEvent = typeof value.kind === "string" && value.kind.includes(".");
	// Assistant text was projected with the billing results before completion was saved.
	if (
		value.kind === "message.completed" &&
		isPlainRecord(value.payload) &&
		value.payload.billingFiguresProjected === true
	) {
		const { billingFiguresProjected: _projected, ...payload } = value.payload;
		const event = { ...value, payload };
		return live ? event : withoutHomeRunCosts(event);
	}
	if (
		isEvent &&
		live &&
		/^(?:message\.|approval\.resolved$)/.test(String(value.kind))
	)
		return value;
	const record = isEvent ? withoutHomeRunCosts(value) : value;
	const next = Object.fromEntries(
		Object.entries(record).map(([key, item]) => {
			// Run again reuses this input verbatim, including keys like "result".
			if (key === "params") return [key, item];
			const filtered = RETURNED.has(key)
				? withoutRunFigures(item)
				: runReadWithoutFigures(item, live);
			return [key, filtered];
		}),
	);
	// The digest proves the saved bytes, which this reader did not get.
	if (typeof next.sha256 === "string" && next.content !== record.content)
		next.sha256 = null;
	return next;
}
