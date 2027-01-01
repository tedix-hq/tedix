import {
	BILLING_FIGURE_TOOLS,
	BILLING_FIGURES_PATH,
} from "./billing-figure-tools";
import type { JsonValue } from "../schemas/common";
import {
	type FigureContext,
	billingEvidence,
	hasOwnSubject,
	isAgentCharge,
	isBillingShare,
	isCustomers,
	isOwnedLabel,
	namesOtherSubject,
	plainLabel,
} from "./billing-evidence";
import {
	CUT_TEXT,
	ROUTING_LABEL,
	holdsShare,
	isBareShare,
	isSpecialLine,
	judgeList,
	judgePair,
	withoutSplitReadings,
} from "./split-billing-readings";
import {
	isPlainRecord,
	withoutRunnerNoteFigures,
	withoutFigure,
} from "./work-billing-figures";

/**
 * Work notes are read by people without billing access, by agents and by
 * chats. These projections take billing figures out of what they read. They
 * never change the records that routing, admission and settlement use.
 */

const WITHHELD = `[see ${BILLING_FIGURES_PATH}]`;
const RECEIPT = "Runner choice: ";

const NUMBER = String.raw`\d[\d.,]*(?<![.,])(?:\s?[kmb]\b)?`;
/** A count of credits is a billing figure wherever it appears. Tokens are not. */
const UNITS = new RegExp(String.raw`(?:[$€£]\s?)?${NUMBER}\s?credits?\b`, "gi");
const MONEY = new RegExp(
	String.raw`[$€£]\s?${NUMBER}|\b(?:usd|eur)\s?${NUMBER}|${NUMBER}\s?(?:usd|eur|dollars?|euros?)\b`,
	"gi",
);
const READ_FIGURE = new RegExp(
	String.raw`${MONEY.source}|${NUMBER}\s?(?:%|credits?\b|tokens?\b)`,
	"gi",
);
const FIGURE_OR_WITHHELD = new RegExp(
	String.raw`${READ_FIGURE.source}|\[see /usage\]`,
	"gi",
);
const AMOUNT_BOUNDARY =
	/[,.!?;]\s+|\s+\((?=[a-z])|\s+(?:and|but|while|whereas|so|plus|versus|including|excluding)\s+/i;
const PERCENT = /\d[\d.,]*\s?(?:%|percent\b|(?:percentage )?points\b)/gi;
/** "balance: 12", "allowance 40 remaining": a reading without a unit. */
const LABELLED =
	/\b(allowance|credits?|balance|headroom|quota)(\s*(?:is|was|of|at|left|remaining|used|now|about)?\s*[:=~]?\s*)\d[\d.,]*(?<![.,])(?![\w-]|[.,]\d|\s?(?:%|percent|(?:percentage )?points|usd\b|eur\b|dollars?\b|euros?\b))/gi;
const LABELLED_COST =
	/\b(costs?|spend|spent)(\s*(?:is|was|of|about)?\s*[:=~]?\s*)\d[\d.,]*(?=\s*(?:[;)\]}"']|$))/gi;
/** What a route's forecast counts without a unit: "forecast 9.4 today". */
const ROUTING_COUNT = new RegExp(
	String.raw`(\b(?:forecast|floor in|left, about)\s)${NUMBER}|${NUMBER}(?=\s(?:per run|days short)\b)`,
	"gi",
);
/** "Codex: 61" under "Plan usage": a value without a unit. */
const PLAIN_NUMBER = /(?<![\w./-])\d[\d.,]*(?![\w-]|\s?%)/g;
const COUNTED =
	/\b(?:tokens?|attempts?|runs?|turns?|versions?|work|commits?|ids?|numbers?|counts?|seconds?|minutes?|hours?|days?|dates?|time|resets?|started|updated|max|min)\b/i;
/** Labels that also head counts and settings: "Usage", "Plan", "Rate limits". */
const HEADS_COUNTS =
	/^\W*(?:(?:the|token|tokens|api) )*(?:plan|usage|pace|weekly|subscriptions?|(?:usage|rate|daily|monthly) limits?|daily|monthly)\W*$/i;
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

/** Everyday words that another word in the name can own: "diskQuota". */
const EVERYDAY_KEY = new Set([
	"balance",
	"charge",
	"charged",
	"charges",
	"headroom",
	"quota",
]);

function isFigureKey(key: string): boolean {
	const parts = words(key);
	// "planUsage" is a reading; "usage" alone holds token counts.
	if (parts.includes("usage") && parts.includes("plan")) return true;
	const figures = parts.filter((part) => FIGURE_WORDS.has(part));
	if (figures.length)
		return !(
			figures.every((part) => EVERYDAY_KEY.has(part)) &&
			namesOtherSubject(parts.join(" "))
		);
	return isUseKey(key) && parts.includes("percent");
}

/** "remainingUsd", "usedPercent" or "left", but not "remainingTests". */
function isUseKey(key: string): boolean {
	const parts = words(key).filter(Boolean);
	return (
		parts.some((part) => /^(?:used|left|remaining)$/.test(part)) &&
		parts.every((part) =>
			/^(?:used|left|remaining|percent|percentage|pct|share|usd|eur|credits?|amount|units?|value|points|total|weekly|session|plan|tokens)$/.test(
				part,
			),
		)
	);
}

/** Whether a number without a unit is the value of a label that names a reading. */
function isLabelledNumber(said: string, labels: readonly string[]): boolean {
	if (COUNTED.test(said) || namesOtherSubject(said)) return false;
	const label = labels.find(
		(text) =>
			billingEvidence(text, "amount") > 0 ||
			namesOtherSubject(text) ||
			isOwnedLabel(text),
	);
	return (
		label !== undefined &&
		billingEvidence(label, "amount") > 0 &&
		!isOwnedLabel(label) &&
		!HEADS_COUNTS.test(plainLabel(label))
	);
}

/** Same length, so that places in the text stay the same. */
const blank = (text: string) =>
	text.replaceAll(WITHHELD, "~".repeat(WITHHELD.length));

/** Two clauses can report separate costs. Keep each figure with its own subject. */
function mapAmountClauses(
	text: string,
	map: (clause: string, start: number, end: number) => string,
): string {
	let start = 0;
	return amountClauses(text)
		.map((part, index) => {
			const end = start + part.length;
			const kept = index % 2 === 0 ? map(part, start, end) : part;
			start = end;
			return kept;
		})
		.join("");
}

/** Clause text at even positions, original separators at odd positions. */
export function amountClauses(text: string): string[] {
	const amounts = [...text.matchAll(FIGURE_OR_WITHHELD)];
	let start = 0;
	const parts: string[] = [];
	for (const [index, amount] of amounts.slice(0, -1).entries()) {
		const after = amount.index + amount[0].length;
		const boundary = AMOUNT_BOUNDARY.exec(
			text.slice(after, amounts[index + 1]!.index),
		);
		if (!boundary) continue;
		const end = after + boundary.index;
		parts.push(text.slice(start, end), boundary[0]);
		start = end + boundary[0].length;
	}
	return [...parts, text.slice(start)];
}

function withoutMoneyFigures(
	text: string,
	labels: readonly string[],
	before: string,
	behind: string,
): string {
	const labelledCharge = labels.some(isAgentCharge);
	return mapAmountClauses(text, (clause, start, end) => {
		const subject =
			(start === 0 ? before : "") +
			blank(clause) +
			(end === text.length ? behind : "");
		const billing =
			isAgentCharge(subject) || (labelledCharge && !namesOtherSubject(subject));
		return billing
			? clause
					.replace(LABELLED_COST, `$1$2${WITHHELD}`)
					.replace(MONEY, WITHHELD)
			: clause;
	});
}

/** One sentence without billing figures, read with the labels it belongs to. */
function withoutFigures(sentence: string, context: FigureContext = {}): string {
	// A note that was already projected must read the same again.
	const labels = (context.labels ?? []).map((label) =>
		plainLabel(blank(label)),
	);
	const before = context.before ? `${blank(context.before)} ` : "";
	const behind = context.behind ? ` ${blank(context.behind)}` : "";
	const joined = { ...context, labels };
	const said = plainLabel(before + blank(sentence) + behind);
	let text = sentence.replace(PERCENT, (match, at: number) =>
		isBillingShare(
			before + blank(sentence) + behind,
			before.length + at,
			before.length + at + match.length,
			joined,
		)
			? WITHHELD
			: match,
	);
	// "61 / 100 %" is one reading.
	if (context.bare && text !== sentence && isBareShare(sentence))
		text = text.replace(PLAIN_NUMBER, WITHHELD);
	text = text
		.replace(JSON_NUMBER, (match, key: string) =>
			isFigureKey(key) || isUseKey(key) ? `"${key}":"${WITHHELD}"` : match,
		)
		.replace(UNITS, WITHHELD);
	text = withoutMoneyFigures(text, labels, before, behind);
	text = text.replace(
		LABELLED,
		(match, label: string, middle: string, at: number) =>
			isOwnedLabel(
				text
					.slice(Math.max(0, at - 40), at + label.length)
					.replace(/^.*[,;:|]/s, ""),
			)
				? match
				: `${label}${middle}${WITHHELD}`,
	);
	if (labels.includes(ROUTING_LABEL))
		text = text.replace(
			ROUTING_COUNT,
			(_match, words = "") => words + WITHHELD,
		);
	return context.bare &&
		text === sentence &&
		!holdsShare(sentence) &&
		!sentence.match(MONEY) &&
		isLabelledNumber(said, labels)
		? text.replace(PLAIN_NUMBER, WITHHELD)
		: text;
}

/** The sentences of one line of JSON or of a receipt that was cut. */
const withoutLineFigures = (line: string) =>
	line
		.split(/((?<=[.;!?])\s+)/)
		.map((part) => (/\d/.test(part) ? withoutFigures(part) : part))
		.join("");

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

/** Record ids and times, one per line. Most of a Work answer is these. */
const IDS_AND_TIMES =
	/^(?:(?:[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}|\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z)(?:\n(?!$)|$))+$/;

const READ = new RegExp(`(?:${BILLING_FIGURE_TOOLS.join("|")})(?![a-z_])`);

/**
 * What a listed billing read returned, on the line that names the read. Its
 * figures need no other sign: a token count or an invoice line is one here.
 */
const withoutReadFigures = (text: string): string =>
	READ.test(text)
		? text
				.split("\n")
				.map((line) =>
					READ.test(line)
						? mapAmountClauses(line, (clause) =>
								READ.test(clause)
									? clause.replace(READ_FIGURE, WITHHELD)
									: clause,
							)
						: line,
				)
				.join("\n")
		: text;

/** A note as anyone may read it: billing figures replaced, the words kept. */
export function publicWorkText(text: string): string {
	if (!/\d/.test(text) || IDS_AND_TIMES.test(text)) return text;
	const routing = publicRoutingNote(text);
	if (routing !== null) return routing;
	const result = withoutRunnerNoteFigures(
		withoutSplitReadings(withoutReadFigures(text), withoutFigures, (line) =>
			isSpecialLine(line) ? withoutLineFigures(line) : undefined,
		),
	);
	return result === text ? text : withinLimit(result, text.length);
}

/**
 * Response fields have a maximum length, a multiple of 100, and a link can be
 * longer than its figure. The last links shrink to "…" until the note fits, so
 * that it never loses its own words.
 */
function withinLimit(note: string, length: number): string {
	const limit = Math.max(150, Math.ceil(length / 100) * 100);
	const parts = note.split(WITHHELD);
	const long = Math.ceil((note.length - limit) / (WITHHELD.length - 1));
	const whole = parts.length - 1 - Math.max(0, long);
	return parts
		.map((part, at) => (at ? (at <= whole ? WITHHELD : "…") + part : part))
		.join("")
		.slice(0, limit);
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

/** A list read as one table or note, or each entry on its own. */
export const publicWorkList = (
	list: readonly unknown[],
	walk: (entry: unknown) => unknown,
	numbers = true,
): unknown[] =>
	judgeList(list, withoutFigures, publicWorkText, numbers) ?? list.map(walk);

/** One field, read with the label beside it in the same record. */
export const publicWorkField = (
	record: Record<string, unknown>,
	key: string,
	walk: (entry: unknown) => unknown,
	numbers = true,
): unknown =>
	judgePair(record, key, withoutFigures, numbers) ?? walk(record[key]);

function publicValue(value: unknown): unknown {
	if (typeof value === "string") return publicWorkText(value);
	if (Array.isArray(value)) return publicWorkList(value, publicValue);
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
			const kept = withoutFigure(key, value, () =>
				publicWorkField(input, key, publicValue),
			);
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
		return publicWorkList(value, publicWorkResponse, false);
	if (!isPlainRecord(value)) return value;
	return Object.fromEntries(
		Object.entries(value).flatMap(([key, entry]) => {
			if (RESPONSE_REQUEST_KEYS.has(key)) return [[key, entry]];
			if (OPEN_JSON_KEYS.has(key) && isPlainRecord(entry))
				return [[key, publicWorkMetadata(entry)]];
			const kept = withoutFigure(key, entry, () =>
				publicWorkField(value, key, publicWorkResponse, false),
			);
			return kept === undefined ? [] : [[key, kept]];
		}),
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
		return publicWorkList(value, workResponseWithFigures, false);
	if (!isPlainRecord(value)) return value;
	return Object.fromEntries(
		Object.entries(value).map(([key, entry]) => [
			key,
			RESPONSE_REQUEST_KEYS.has(key) ||
			DECISION_KEYS.has(key) ||
			isFigureKey(key)
				? entry
				: publicWorkField(value, key, workResponseWithFigures, false),
		]),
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
			? DECISION_FIELD.test(json) || withoutLineFigures(json) !== json
			: LOOSE_NUMBER.test(json);
		return figures ? `${RECEIPT}${WITHHELD}` : line;
	}
	const kept = withoutWorkFigures(receipt);
	return kept === receipt ? line : RECEIPT + JSON.stringify(kept);
}

/**
 * A saved line that is no prose: a receipt, JSON, or a pick with its reason.
 * Undefined for prose, which is read together with the lines around it.
 */
function savedSpecialLine(line: string, next?: string): string | undefined {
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
	return isSpecialLine(line) ? withoutLineFigures(line) : undefined;
}

const savedLines = (text: string, after?: string) =>
	withoutRunnerNoteFigures(
		withoutSplitReadings(
			text,
			withoutFigures,
			(line, next) =>
				savedSpecialLine(line, next || after) ??
				(READ.test(line)
					? withoutLineFigures(withoutReadFigures(line))
					: undefined),
		),
	);

/** JSON that was cut: a label counts only inside its own text. */
function savedCutJson(json: string): string {
	const texts = (part: string, after?: string) =>
		savedLines(
			part
				.replace(/":\s*"/g, (start) => `${start}${CUT_TEXT}\n`)
				.replace(/"(?=\s*[,}\]])/g, `\n${CUT_TEXT}"`),
			after,
		)
			.replaceAll(`${CUT_TEXT}\n`, "")
			.replaceAll(`\n${CUT_TEXT}`, "");
	// A receipt inside a note is JSON of its own.
	return json
		.split(/(^Runner choice: .*$)/m)
		.map((part, at, parts) =>
			part.startsWith(RECEIPT)
				? savedReceipt(part)
				: texts(part, parts[at + 1]),
		)
		.join("");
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
	// A note inside cut JSON still has its quotes and line breaks escaped.
	const plain = text.replace(CUT_JSON_ESCAPE, (_match, char: string) =>
		char === "n" ? "\n" : char,
	);
	const kept = cut ? savedCutJson(plain) : savedLines(plain);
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
		const next =
			judgeList(value, withoutFigures, savedText) ??
			value.map((entry) => withoutWorkFigures(entry));
		if (value.some(Array.isArray))
			return JSON.stringify(next) === JSON.stringify(value) ? value : next;
		return next.some((entry, at) => entry !== value[at]) ? next : value;
	}
	if (!isPlainRecord(value)) return value;
	let changed = false;
	const next: Record<string, unknown> = {};
	for (const [key, entry] of Object.entries(value)) {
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
				: (judgePair(value, key, withoutFigures) ??
					withoutWorkFigures(
						JSON.stringify(field) === JSON.stringify(entry) ? entry : field,
					));
		if (kept !== entry) changed = true;
		if (kept !== undefined) next[key] = kept;
	}
	return changed ? next : value;
}

const shares = (text: string) => text.match(/\d\s?(?:%|percent\b)/gi)?.length;

/**
 * Whether a text that can also be about a customer's own money quotes a share
 * of a plan. Amounts and credits do not count here.
 */
export const holdsPlanShare = (text: string): boolean =>
	shares(savedLines(text)) !== shares(text);

/**
 * Whether separate answers of one turn can give a reading together: one names
 * it and another holds a share that says nothing about itself.
 */
export function holdsSplitReading(answers: readonly string[]): boolean {
	const lines = answers
		.flatMap((text) => text.split("\n"))
		.filter((line) => line.trim());
	return (
		lines.some((line) => billingEvidence(blank(line), "share") === 2) &&
		lines.some(
			(line, at) =>
				isBareShare(line) &&
				!namesOtherSubject(lines[at - 1] ?? "") &&
				!isOwnedLabel(lines[at - 1] ?? ""),
		)
	);
}

const FIGURE = new RegExp(
	String.raw`${PERCENT.source}|${UNITS.source}|${MONEY.source}|${NUMBER}\s?tokens?\b`,
	"gi",
);

/**
 * The figures of a text that do not say they measure something else. After a
 * chat read a billing figure, any of these can repeat it. Only a share can be
 * cleared by its subject, and an organization's own money only where the
 * caller accepts it.
 */
export function unclearFigures(text: string, customersMoney = false): string[] {
	const found: string[] = [];
	const collect = (sentence: string, context: FigureContext = {}) => {
		const own = customersMoney && isCustomers(sentence);
		for (const { 0: figure, index } of blank(sentence).matchAll(FIGURE))
			if (
				!own &&
				!(
					/(?:%|percent|points)$/i.test(figure) &&
					hasOwnSubject(sentence, index, index + figure.length, context)
				)
			)
				found.push(figure);
		return sentence;
	};
	withoutSplitReadings(text, collect, (line) =>
		isSpecialLine(line) ? collect(line) : undefined,
	);
	return found;
}

/** Whether a line of a text names a plan or credit reading in so many words. */
export const namesPlanReading = (text: string): boolean =>
	text.split("\n").some((line) => billingEvidence(blank(line), "share") === 2);
