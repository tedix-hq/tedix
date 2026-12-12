import { APP_RUNTIME_ENTRY } from "../schemas/os-app-runtime";
import type { DecisionLearningModel } from "../schemas/decision-learning";
import type { DeckNotUsefulReason } from "../schemas/deck-pipeline";
import {
	classifyDeckCard,
	DEFAULT_DECK_ROUTING,
	DECISION_DECK_ENTRY,
	DecisionDeckConfigSchema,
	type DecisionEnvelope,
	DecisionEnvelopeSchema,
	type DeckRoutingPolicy,
	learnedFeed,
	matchesDeckClass,
} from "../schemas/os-decision-deck";
import { cardIsDue, isCardScheduleField } from "./card-schedule";
import {
	type CardActionKind,
	CARD_REVIEW_ENTRY,
	type CardReviewConfig,
	CardReviewConfigSchema,
	type CardReviewSource,
} from "../schemas/os-card-review";
import type { OsGadgetManifest } from "@tedix/api-contract/schemas/os-gadgets";
import type { OsOutput } from "@tedix/api-contract/schemas/os-output-content";

/**
 * Card review: a built-in workspace app that turns a factory's card sheets
 * into one-card-at-a-time decisions. Everything tenant-specific — which
 * workspaces, which sheet titles, which columns, what "Do it" means — is the
 * app's manifest `config`; this module is the engine that reads it.
 *
 * Verdicts are written back into the card sheet's own cells, so a factory that
 * already reads those cells keeps working unchanged.
 */

export type CardReviewConfigResult =
	| { kind: "none" }
	| { kind: "invalid"; message: string }
	| { kind: "ok"; config: CardReviewConfig };

/** Whether a manifest selects this built-in app, and with which settings. */
export function cardReviewConfigFromManifest(
	manifest: OsGadgetManifest | null | undefined,
): CardReviewConfigResult {
	if (manifest?.entry.trim() !== CARD_REVIEW_ENTRY) return { kind: "none" };
	const parsed = CardReviewConfigSchema.safeParse(manifest.config);
	if (!parsed.success) {
		const issue = parsed.error.issues[0];
		return {
			kind: "invalid",
			message: issue
				? `${issue.path.join(".") || "config"}: ${issue.message}`
				: "The app settings are not valid",
		};
	}
	return { kind: "ok", config: parsed.data };
}

/**
 * The factory card sources an app manifest names: a Card review app's
 * `sources` or a Decision Deck app's `factorySources`; null for other apps
 * or invalid settings.
 */
export function factorySourcesFromManifest(manifest: unknown): {
	path: "sources" | "factorySources";
	sources: CardReviewSource[];
} | null {
	if (!manifest || typeof manifest !== "object") return null;
	const { entry, config } = manifest as {
		entry?: unknown;
		config?: { settings?: { workView?: unknown; workConfig?: unknown } };
	};
	if (entry === APP_RUNTIME_ENTRY && config?.settings?.workView === "deck") {
		const parsed = DecisionDeckConfigSchema.safeParse(
			config.settings.workConfig,
		);
		return parsed.success
			? { path: "factorySources", sources: parsed.data.factorySources }
			: null;
	}
	if (entry === CARD_REVIEW_ENTRY) {
		const parsed = CardReviewConfigSchema.safeParse(config);
		return parsed.success
			? { path: "sources", sources: parsed.data.sources }
			: null;
	}
	if (entry === DECISION_DECK_ENTRY) {
		const parsed = DecisionDeckConfigSchema.safeParse(config);
		return parsed.success
			? { path: "factorySources", sources: parsed.data.factorySources }
			: null;
	}
	return null;
}

type Cell = string | number | boolean | null;
export type SheetBody = { columns: string[]; rows: Cell[][] };

const DEFAULT_CHIPS = {
	useful: ["Good catch", "Great angle", "Timely"],
	notUseful: ["Wrong person", "Not timely", "Too generic", "Already handled"],
} as const;

export function reasonChips(
	source: CardReviewSource,
	verdict: "useful" | "notUseful",
): readonly string[] {
	const skip = source.scoring?.skipReasonChips ?? [];
	if (verdict === "notUseful" && skip.length > 0)
		return skip.map((chip) => chip.label);
	return source.reasonChips?.[verdict] ?? DEFAULT_CHIPS[verdict];
}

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
	scheduleDates?: string[];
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

/** The learning class of a factory card: `factory:<source label>:<type>`. */
export function factoryLearningClass(sourceLabel: string, type: string) {
	return `factory:${sourceLabel}:${type || "card"}`.slice(0, 100);
}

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

/** The "why" cell without its rule ids, which the card keeps behind Details. */
export function plainWhy(why: string): string {
	const text = why
		.replace(/\(?\bR\d{1,3}\b(\s*[,/&]\s*R\d{1,3}\b)*\)?\s*:?\s*/g, "")
		.replace(/\s{2,}/g, " ")
		.trim();
	return text.charAt(0).toUpperCase() + text.slice(1);
}

const ACTION_LABEL_MAX = 40;

/** Whether an action cell is short enough to name the Do it button. */
export function isActionLabel(action: string | null): action is string {
	return !!action && action.length <= ACTION_LABEL_MAX;
}

/**
 * The Do it button's label: the card's own action, or null to hide the button
 * when the card has none. A sheet without an action column, or an older long
 * action sentence, falls back to the configured label.
 */
export function doItLabel(
	source: Pick<CardReviewSource, "doIt" | "doItLabel">,
	card: Pick<ReviewCard, "action">,
): string | null {
	if (card.action === "") return null;
	if (isActionLabel(card.action)) return card.action;
	return (
		source.doItLabel ??
		(source.doIt === "copy_and_open" ? "Copy draft and open" : "Do it")
	);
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
 * What makes two cards the same card across runs: a factory that surfaces one
 * thread again on a later day writes a new row, so the row key differs.
 */
export function cardIdentity(
	card: Pick<ReviewCard, "sourceIndex" | "type" | "link" | "sourceText">,
): string {
	const target = card.link ?? card.sourceText.toLowerCase();
	return `${card.sourceIndex}|${card.type.trim().toLowerCase()}|${target}`;
}

const DAY_MS = 86_400_000;

/**
 * Applies each source's `scoring`: drops cards from runs older than
 * maxAgeDays, collapses repeats of one card (a decided copy wins, else the
 * newest run), then keeps the topN best-scored cards per run day. Decided
 * cards count toward topN, so deciding a card never pulls in another one.
 * Sources without scoring pass through unchanged; order is preserved.
 */
export function scoredCards<T extends ReviewCard>(
	cards: readonly T[],
	sources: readonly (Pick<CardReviewSource, "scoring"> | undefined)[],
	now = new Date(),
): T[] {
	const scoring = (card: T) => sources[card.sourceIndex]?.scoring;
	if (!cards.some(scoring)) return [...cards];
	const survivors = new Map<string, T>();
	for (const card of cards) {
		const config = scoring(card);
		if (!config) continue;
		if (
			config.maxAgeDays !== undefined &&
			now.getTime() - Date.parse(card.runCreatedAt) > config.maxAgeDays * DAY_MS
		)
			continue;
		const identity = cardIdentity(card);
		const kept = survivors.get(identity);
		if (
			!kept ||
			(isOpen(kept) && !isOpen(card)) ||
			(isOpen(kept) === isOpen(card) && card.runCreatedAt > kept.runCreatedAt)
		)
			survivors.set(identity, card);
	}
	const byDay = new Map<string, T[]>();
	for (const card of survivors.values()) {
		const day = `${card.sourceIndex}|${card.runCreatedAt.slice(0, 10)}`;
		byDay.set(day, [...(byDay.get(day) ?? []), card]);
	}
	const kept = new Set<T>();
	for (const group of byDay.values()) {
		const topN = scoring(group[0]!)?.topN;
		const ranked =
			topN === undefined
				? group
				: group
						.map((card, order) => ({ card, order }))
						.sort(
							(a, b) =>
								(b.card.score ?? -1) - (a.card.score ?? -1) ||
								a.order - b.order,
						)
						.slice(0, topN)
						.map(({ card }) => card);
		for (const card of ranked) kept.add(card);
	}
	return cards.filter((card) => !scoring(card) || kept.has(card));
}

/**
 * One line on why the factory ranked this card: its two features with the
 * largest weighted contribution (the feature value when no weights are set).
 */
export function whyThisCard(
	source: Pick<CardReviewSource, "scoring"> | undefined,
	card: Pick<ReviewCard, "features">,
): string | null {
	if (!card.features) return null;
	const weights = source?.scoring?.weights ?? {};
	const weighted = Object.keys(weights).length > 0;
	const top = Object.entries(card.features)
		.map(([name, value]) => ({
			name,
			contribution: (weighted ? (weights[name] ?? 0) : 1) * value,
		}))
		.filter((entry) => entry.contribution > 0)
		.sort((a, b) => b.contribution - a.contribution)
		.slice(0, 2);
	return top.length > 0
		? top.map((entry) => entry.name.replace(/_/g, " ")).join(", ")
		: null;
}

/** The skip chip a reason starts with ("Chip, Chip: note"), and the shared reason it maps to. */
export function skipReasonFor(
	source: Pick<CardReviewSource, "scoring">,
	reason: string,
): { factoryReason: string; sharedReason: DeckNotUsefulReason | null } | null {
	const chips = source.scoring?.skipReasonChips ?? [];
	if (chips.length === 0 || !reason) return null;
	const picked = reason
		.split(":")[0]!
		.split(",")
		.map((part) => part.trim().toLowerCase());
	const chip = chips.find((entry) =>
		picked.includes(entry.label.toLowerCase()),
	);
	return chip ? { factoryReason: chip.label, sharedReason: chip.mapsTo } : null;
}

/** Learning-event metadata every surface records with a factory verdict. */
export function factoryVerdictLearning(
	source: Pick<CardReviewSource, "label" | "scoring">,
	card: Pick<ReviewCard, "type" | "score" | "features">,
	reason: string,
) {
	const skip = skipReasonFor(source, reason);
	return {
		decisionClass: factoryLearningClass(source.label, card.type),
		...(card.score === null ? {} : { score: card.score }),
		...(card.features ? { features: card.features } : {}),
		...(skip
			? { factoryReason: skip.factoryReason, sharedReason: skip.sharedReason }
			: {}),
	};
}

/**
 * The decision envelope a factory card carries into Work as
 * `metadata.decisionDeck`, so routing and learning treat it like any other
 * proposal. Display and learning context only; it grants nothing.
 */
export function factoryCardDecisionEnvelope(
	source: CardReviewSource,
	card: ReviewCard,
): DecisionEnvelope {
	const why = plainWhy(card.why);
	const proposal =
		card.action ||
		why ||
		sourceParts(card.sourceText).label ||
		`Card ${card.number}`;
	const maxAgeDays = source.scoring?.maxAgeDays;
	const runAt = Date.parse(card.runCreatedAt);
	return DecisionEnvelopeSchema.parse({
		version: 1,
		kind: "proposal",
		classId: (card.type.trim().toLowerCase() || "card").slice(0, 100),
		proposal: proposal.slice(0, 500),
		whyNow: (why || `Surfaced by the ${source.label} factory`).slice(0, 2000),
		recommendation: proposal.slice(0, 4000),
		...(card.draft ? { preview: { body: card.draft.slice(0, 40000) } } : {}),
		reversibility: "unknown",
		protectedEffects: source.protectedEffects ?? [],
		blastRadius: `One ${source.label} card`,
		confidence: card.score,
		costOfWaiting: card.timing || "Not stated by the factory",
		...(maxAgeDays !== undefined && Number.isFinite(runAt)
			? { expiresAt: new Date(runAt + maxAgeDays * DAY_MS).toISOString() }
			: {}),
		reasoning: (card.why || proposal).slice(0, 8000),
		options: [
			{
				id: "do-it",
				label: isActionLabel(card.action) ? card.action : "Do it",
				intent: "approve",
				consequence: "Carries out the card's proposed action.",
				cost: card.effort || "Not stated by the factory",
			},
			{
				id: "not-useful",
				label: "Not useful",
				intent: "reject",
				consequence: "Declines the card; its reason teaches the factory.",
				cost: "Nothing changes.",
			},
		],
	});
}

/** A card is open until any verdict cell carries a value. */
export function isOpen(card: Pick<ReviewCard, "useful" | "reason" | "done">) {
	return !card.useful && !card.reason && !card.done;
}

/** One consistent Reason form the factory can count: "Chip, Chip: free text". */
export function formatReason(chips: readonly string[], text: string): string {
	const note = text.trim().replace(/\s+/g, " ");
	const head = chips.join(", ");
	if (head && note) return `${head}: ${note}`;
	return head || note;
}

export type Verdict =
	| { kind: "useful"; reason: string }
	| { kind: "not_useful"; reason: string }
	| { kind: "do_it"; reason: string };

/** The cells a verdict writes, by configured column name. */
export function verdictCells(
	source: CardReviewSource,
	card: Pick<ReviewCard, "useful">,
	verdict: Verdict,
): Record<string, string> {
	const { columns } = source;
	switch (verdict.kind) {
		case "useful":
			return { [columns.useful]: "yes", [columns.reason]: verdict.reason };
		case "not_useful":
			return {
				[columns.useful]: "no",
				[columns.reason]: verdict.reason,
				[columns.done]: "no",
			};
		case "do_it":
			return {
				[columns.useful]: card.useful || "yes",
				[columns.reason]: verdict.reason,
				[columns.done]: "yes",
			};
	}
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

/** Snoozed until the next local day; stored per viewer only. */
export function snoozeUntil(now: Date): string {
	const next = new Date(now);
	next.setHours(24, 0, 0, 0);
	return next.toISOString();
}

export function isSnoozed(
	snoozes: Record<string, string>,
	key: string,
	now: Date,
): boolean {
	const until = snoozes[key];
	return until !== undefined && until > now.toISOString();
}

/**
 * The review queue: open, unsnoozed cards in the selected channel, in the
 * configured source order (an install lists its own workspace first), then
 * newest run first, best factory score, then sheet order; skipped cards move
 * to the end.
 */
export function reviewQueue(
	cards: readonly ReviewCard[],
	options: {
		channel: string | null;
		snoozes: Record<string, string>;
		skipped: readonly string[];
		now: Date;
		timeZone?: string;
	},
): ReviewCard[] {
	const open = cards
		.filter(
			(card) =>
				isOpen(card) &&
				cardIsDue(card, options.now, options.timeZone) &&
				(options.channel === null || card.channel === options.channel) &&
				!isSnoozed(options.snoozes, card.key, options.now),
		)
		.sort((a, b) =>
			a.sourceIndex !== b.sourceIndex
				? a.sourceIndex - b.sourceIndex
				: a.runCreatedAt === b.runCreatedAt
					? a.outputId === b.outputId
						? (b.score ?? -1) - (a.score ?? -1) || a.rowIndex - b.rowIndex
						: a.outputId.localeCompare(b.outputId)
					: b.runCreatedAt.localeCompare(a.runCreatedAt),
		);
	const skipped = new Map(options.skipped.map((key, i) => [key, i]));
	return [
		...open.filter((card) => !skipped.has(card.key)),
		...open
			.filter((card) => skipped.has(card.key))
			.sort((a, b) => skipped.get(a.key)! - skipped.get(b.key)!),
	];
}

/**
 * What a run_skill Do it does with this card: the first configured kind whose
 * match text appears in the card's type, else in its action; work otherwise.
 */
export function cardActionKind(
	source: Pick<CardReviewSource, "run">,
	card: Pick<ReviewCard, "type" | "action">,
): CardActionKind {
	const actions = source.run?.actions ?? [];
	for (const cell of [card.type, card.action ?? ""]) {
		const lower = cell.toLowerCase();
		if (!lower) continue;
		const found = actions.find((entry) =>
			entry.match.some((text) => lower.includes(text.toLowerCase())),
		);
		if (found) return found.kind;
	}
	return "work";
}

/** Kinds that change the owner's mailbox and so need organise access. */
export function needsOrganise(kind: CardActionKind): boolean {
	return kind !== "work";
}

/** Where a run writes its outcome when the source names no result column. */
export const DEFAULT_RESULT_COLUMN = "Result";

/** The params a run_skill Do it starts its skill with. */
export function runParams(
	source: CardReviewSource,
	card: Pick<ReviewCard, "outputId" | "rowIndex" | "action">,
	kind: CardActionKind,
	reason = "",
): Record<string, unknown> {
	const { columns } = source;
	return {
		cardSheetId: card.outputId,
		row: card.rowIndex,
		kind,
		action: card.action ?? "",
		reason,
		columns: {
			type: columns.type ?? null,
			source: columns.source,
			who: columns.who ?? null,
			why: columns.why,
			action: columns.action ?? null,
			draft: columns.draft ?? null,
			useful: columns.useful,
			reason: columns.reason,
			done: columns.done,
			result: columns.result ?? DEFAULT_RESULT_COLUMN,
		},
		actions: source.run?.actions ?? [],
		...(source.run?.workProjectId
			? { workProjectId: source.run.workProjectId }
			: {}),
	};
}

const WORK_LINK = /\/work\/items\/[0-9a-f-]{36}/i;

/** A result cell split into its text and the Work item it links, if any. */
export function resultParts(result: string): {
	text: string;
	workHref: string | null;
	failed: boolean;
} {
	const match = WORK_LINK.exec(result);
	return {
		text: match ? result.replace(match[0], "").trim() : result,
		workHref: match ? match[0] : null,
		failed: /^failed\b/i.test(result),
	};
}

/** Factory type is the producer's value class; prose alone cannot promote a card. */
export function routeFactoryCard(
	card: Pick<ReviewCard, "type" | "key" | "sourceLabel"> &
		Partial<Pick<ReviewCard, "score">>,
	policy?: DeckRoutingPolicy,
	now = new Date(),
	model?: DecisionLearningModel,
) {
	const learningClass = factoryLearningClass(card.sourceLabel, card.type);
	const learnedUsefulness = model?.config.enabled
		? model.weights.usefulness.find(
				(weight) => weight.key === `class:${learningClass}`,
			)
		: undefined;
	const classId = card.type.trim().toLowerCase();
	const route = classifyDeckCard(
		{ kind: "proposal", classId, learnedUsefulness, needsPerson: true },
		policy,
		now,
	);
	// A factory card waits on its reviewer's verdict, so a type the policy does
	// not name as routine asks on the Deck instead of slipping into the Feed,
	// unless the reviewer has taught "less like this" for it.
	const rules = policy ?? DEFAULT_DECK_ROUTING;
	const unlisted =
		route.reason === "routine" && !matchesDeckClass(classId, rules.feedClasses);
	return {
		id: card.key,
		score: card.score ?? null,
		...route,
		...(unlisted &&
			(learnedFeed(learnedUsefulness, rules)
				? { reason: "learned_feed" }
				: { destination: "deck" as const, reason: "review" })),
	};
}
