import type { CardReviewSource } from "../schemas/os-card-review";
import type { OsOutput } from "@tedix/api-contract/schemas/os-output-content";

import { isCardScheduleField } from "./card-schedule";

type Cell = string | number | boolean | null;
export type SheetBody = { columns: string[]; rows: Cell[][] };

/** Exact (case-insensitive) header match first, then a header that starts with the configured text. */
export function columnIndex(columns: readonly string[], name: string): number {
	const wanted = name.trim().toLowerCase();
	const exact = columns.findIndex((c) => c.trim().toLowerCase() === wanted);
	if (exact >= 0) return exact;
	return columns.findIndex((c) => c.trim().toLowerCase().startsWith(wanted));
}

export function cellText(value: Cell | undefined): string {
	if (value === null || value === undefined) return "";
	return String(value).trim();
}

const LINK_SCAN_CAP = 2_048;

function isLinkStop(character: string): boolean {
	return (
		character === "<" ||
		character === ">" ||
		character === '"' ||
		character === "'" ||
		character === ")" ||
		/\s/.test(character)
	);
}

/**
 * [start, end) of the next `http(s)://` run at or after `from`, matched like
 * /https?:\/\/[^\s<>"')]+/ but scanned by hand: the unbounded class followed
 * by the trailing-punctuation trim is a polynomial-ReDoS pattern.
 */
function nextLinkSpan(text: string, from: number): [number, number] | null {
	for (let index = from; index < text.length; index++) {
		if (text[index] !== "h") continue;
		const head = text.startsWith("https://", index)
			? "https://"
			: text.startsWith("http://", index)
				? "http://"
				: null;
		if (head === null) continue;
		const body = index + head.length;
		if (body === text.length || isLinkStop(text[body]!)) continue;
		let end = body + 1;
		while (end < text.length && !isLinkStop(text[end]!)) end++;
		return [index, end];
	}
	return null;
}

/** A link run's kept form: capped, without trailing `.,;:` punctuation. */
function linkText(text: string, start: number, end: number): string {
	let limit = Math.min(end, start + LINK_SCAN_CAP);
	while (limit > start && ".,;:".includes(text[limit - 1]!)) limit--;
	return text.slice(start, limit);
}

/** The first link in a cell, without trailing punctuation. */
export function firstLink(text: string): string | null {
	const span = nextLinkSpan(text, 0);
	return span === null ? null : linkText(text, span[0], span[1]);
}

/** A source cell split into readable text and its links (at most three). */
export function sourceParts(text: string): { label: string; links: string[] } {
	const unique = new Set<string>();
	const pieces: string[] = [];
	let cursor = 0;
	for (
		let span = nextLinkSpan(text, cursor);
		span !== null;
		span = nextLinkSpan(text, cursor)
	) {
		pieces.push(text.slice(cursor, span[0]));
		unique.add(linkText(text, span[0], span[1]));
		cursor = span[1];
	}
	pieces.push(text.slice(cursor));
	const links = [...unique].slice(0, 3);
	const withoutLinks = pieces.join("");
	// Scan each separator/whitespace run once; nested regex repetition backtracks.
	const parts: string[] = [];
	let kept = 0;
	for (let index = 0; index < withoutLinks.length;) {
		const start = index;
		let separator = false;
		while (index < withoutLinks.length) {
			const character = withoutLinks[index]!;
			if ("·;,".includes(character)) separator = true;
			else if (!/\s/.test(character)) break;
			index++;
		}
		if (
			separator &&
			(index === withoutLinks.length || withoutLinks[index] === ")")
		) {
			parts.push(withoutLinks.slice(kept, start));
			kept = index;
		}
		if (index === start) index++;
	}
	parts.push(withoutLinks.slice(kept));
	const label = parts
		.join("")
		.replace(/\(\s*\)/g, "")
		.replace(/\s{2,}/g, " ")
		.trim();
	return { label, links };
}

export type ReviewCard = {
	metadata?: Record<string, string>;
	key: string;
	sourceIndex: number;
	sourceLabel: string;
	channel: string;
	outputId: string;
	sheetTitle: string;
	runCreatedAt: string;
	rowIndex: number;
	number: string;
	type: string;
	sourceText: string;
	link: string | null;
	who: string;
	why: string;
	ruleIds: string[];
	/** null when this sheet has no action column (an older run). */
	action: string | null;
	draft: string;
	useful: string;
	reason: string;
	done: string;
	/** A run_skill Do it's outcome, e.g. "Failed: …"; empty until a run writes it. */
	result: string;
	/** Factory score from 0 to 1; null when the sheet has none or the cell is not one. */
	score: number | null;
	/** Named numeric score inputs the factory wrote; null when absent or unreadable. */
	features: Record<string, number> | null;
	/** Face chips; empty when the sheet has no such column. */
	effort: string;
	timing: string;
};

/** A score cell as a number from 0 to 1, else null. */
export function parseCardScore(text: string): number | null {
	if (!text) return null;
	const value = Number(text);
	return Number.isFinite(value) && value >= 0 && value <= 1 ? value : null;
}

const FEATURE_LIMIT = 30;

/** A features cell (a JSON object of named numbers) with its numeric entries, else null. */
export function parseCardFeatures(text: string): Record<string, number> | null {
	if (!text.startsWith("{")) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return null;
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
		return null;
	const entries = Object.entries(parsed)
		.filter(
			(entry): entry is [string, number] =>
				entry[0].length <= 40 &&
				typeof entry[1] === "number" &&
				Number.isFinite(entry[1]),
		)
		.slice(0, FEATURE_LIMIT);
	return entries.length > 0 ? Object.fromEntries(entries) : null;
}

export function channelFor(source: CardReviewSource, haystack: string): string {
	const lower = haystack.toLowerCase();
	for (const channel of source.channels ?? []) {
		if (channel.match.some((m) => lower.includes(m.toLowerCase())))
			return channel.label;
	}
	return source.label;
}

/** Rule ids cited in a "why" cell, e.g. "R4: …" or "R2, R7". */
export function citedRuleIds(why: string): string[] {
	return [...new Set(why.match(/\bR\d{1,3}\b/g) ?? [])];
}

/** Card-sheet outputs for one source, newest run first. */
export function cardSheetsForSource(
	source: CardReviewSource,
	outputs: readonly Pick<
		OsOutput,
		"id" | "title" | "kind" | "status" | "createdAt"
	>[],
) {
	return outputs
		.filter(
			(o) =>
				o.kind === "sheet" &&
				o.status === "active" &&
				o.title.startsWith(source.cardSheetPrefix),
		)
		.sort((a, b) =>
			b.createdAt === a.createdAt
				? b.title.localeCompare(a.title)
				: b.createdAt.localeCompare(a.createdAt),
		)
		.slice(0, source.maxRuns);
}

export type MissingColumns = { sheetTitle: string; missing: string[] };

/** Cards of one sheet in row order, or the configured columns it lacks. */
export function cardsFromSheet(input: {
	source: CardReviewSource;
	sourceIndex: number;
	outputId: string;
	sheetTitle: string;
	runCreatedAt: string;
	body: SheetBody;
}): { cards: ReviewCard[] } | { missing: MissingColumns } {
	const { source, body } = input;
	const col = (name: string | undefined) =>
		name === undefined ? -1 : columnIndex(body.columns, name);
	const required = ["source", "why", "useful", "reason", "done"] as const;
	const missing = required
		.filter((key) => col(source.columns[key]) < 0)
		.map((key) => source.columns[key]);
	if (missing.length > 0)
		return { missing: { sheetTitle: input.sheetTitle, missing } };
	const at = (row: Cell[], name: string | undefined) => {
		const index = col(name);
		return index < 0 ? "" : cellText(row[index]);
	};
	const scheduleColumns = body.columns.flatMap((name, index) =>
		isCardScheduleField(name) ? [index] : [],
	);
	const cards: ReviewCard[] = [];
	body.rows.forEach((row, rowIndex) => {
		const sourceText = at(row, source.columns.source);
		const why = at(row, source.columns.why);
		if (!sourceText && !why) return;
		const who = at(row, source.columns.who);
		const type = at(row, source.columns.type);
		cards.push({
			key: `${input.outputId}:${rowIndex}`,
			metadata: Object.fromEntries(
				scheduleColumns.map((index) => [
					body.columns[index]!,
					cellText(row[index]),
				]),
			),
			sourceIndex: input.sourceIndex,
			sourceLabel: source.label,
			channel: channelFor(source, `${sourceText} ${who} ${type}`),
			outputId: input.outputId,
			sheetTitle: input.sheetTitle,
			runCreatedAt: input.runCreatedAt,
			rowIndex,
			number: at(row, source.columns.number) || String(rowIndex + 1),
			type,
			sourceText,
			link: firstLink(sourceText),
			who,
			why,
			ruleIds: citedRuleIds(why),
			action:
				col(source.columns.action) < 0 ? null : at(row, source.columns.action),
			draft: at(row, source.columns.draft),
			useful: at(row, source.columns.useful),
			reason: at(row, source.columns.reason),
			done: at(row, source.columns.done),
			result: at(row, source.columns.result),
			score: parseCardScore(at(row, source.columns.score)),
			features: parseCardFeatures(at(row, source.columns.features)),
			effort: at(row, source.columns.effort),
			timing: at(row, source.columns.timing),
		});
	});
	return { cards };
}

/**
 * One contiguous rectangle for a row write. Columns between the written ones
 * keep their current values, so the rectangle never clears unrelated cells.
 */
export function rowWrite(
	body: SheetBody,
	rowIndex: number,
	cellsByColumn: Record<string, Cell>,
): { startColumn: number; cells: Cell[][] } {
	const entries = Object.entries(cellsByColumn).map(
		([name, value]) => [columnIndex(body.columns, name), value] as const,
	);
	if (entries.some(([index]) => index < 0))
		throw new Error("A configured column is missing from this sheet");
	const indexes = entries.map(([index]) => index);
	const start = Math.min(...indexes);
	const end = Math.max(...indexes);
	const current = body.rows[rowIndex] ?? [];
	const row: Cell[] = [];
	for (let i = start; i <= end; i += 1) row.push(current[i] ?? null);
	for (const [index, value] of entries) row[index - start] = value;
	return { startColumn: start, cells: [row] };
}

export type PendingRule = {
	key: string;
	sourceIndex: number;
	sourceLabel: string;
	outputId: string;
	rowIndex: number;
	id: string;
	text: string;
};

/** Rules rows whose status is "proposed": the factory's suggested changes. */
export function pendingRules(input: {
	source: CardReviewSource;
	sourceIndex: number;
	outputId: string;
	body: SheetBody;
}): PendingRule[] {
	const rules = input.source.rules;
	if (!rules) return [];
	const status = columnIndex(input.body.columns, rules.statusColumn);
	if (status < 0) return [];
	const id = columnIndex(input.body.columns, rules.idColumn);
	const text = columnIndex(input.body.columns, rules.textColumn);
	return input.body.rows.flatMap((row, rowIndex) =>
		cellText(row[status]).toLowerCase() === "proposed"
			? [
					{
						key: `${input.outputId}:${rowIndex}`,
						sourceIndex: input.sourceIndex,
						sourceLabel: input.source.label,
						outputId: input.outputId,
						rowIndex,
						id: id < 0 ? "" : cellText(row[id]),
						text: text < 0 ? "" : cellText(row[text]),
					},
				]
			: [],
	);
}

/** Rule text by id for one source, so a card can say why in plain words. */
export function ruleTextById(
	source: CardReviewSource,
	body: SheetBody | undefined,
): Map<string, string> {
	const map = new Map<string, string>();
	if (!body || !source.rules) return map;
	const id = columnIndex(body.columns, source.rules.idColumn);
	const text = columnIndex(body.columns, source.rules.textColumn);
	if (id < 0 || text < 0) return map;
	for (const row of body.rows) {
		const key = cellText(row[id]);
		if (key) map.set(key, cellText(row[text]));
	}
	return map;
}
