import type { DecisionLearningModel } from "../schemas/decision-learning";
import type { DeckNotUsefulReason } from "../schemas/deck-pipeline";
import {
	classifyDeckCard,
	DEFAULT_DECK_ROUTING,
	type DecisionEnvelope,
	DecisionEnvelopeSchema,
	type DeckRoutingPolicy,
	learnedFeed,
	matchesDeckClass,
} from "../schemas/os-decision-deck";
import type { CardReviewSource } from "../schemas/os-card-review";
import { sourceParts, type ReviewCard } from "./card-review-sheet";
import { cardIsDue } from "./card-schedule";

/**
 * Card review: a built-in workspace app that turns a factory's card sheets
 * into one-card-at-a-time decisions. Everything tenant-specific — which
 * workspaces, which sheet titles, which columns, what "Do it" means — is the
 * app's manifest `config`; this module applies those settings to cards.
 *
 * Verdicts are written back into the card sheet's own cells, so a factory that
 * already reads those cells keeps working unchanged.
 */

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

/** The learning class of a factory card: `factory:<source label>:<type>`. */
export function factoryLearningClass(sourceLabel: string, type: string) {
	return `factory:${sourceLabel}:${type || "card"}`.slice(0, 100);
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
