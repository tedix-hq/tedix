import type { DeckCard } from "../schemas/attention";
import type { DecisionLearningModel } from "../schemas/decision-learning";
import { isUrgentRuntimeApproval } from "./deck-ask";
import type { DeckPriority } from "../schemas/deck-priority";
import type { DecisionEnvelope } from "../schemas/os-decision-deck";
import { currentDeckCuration, isCriticalDeckCard } from "./deck-curator";
import {
	compareDeckPriority,
	deckPriority,
	type DeckPriorityInput,
} from "./deck-priority";
import { scoreLearning, type LearningCandidate } from "./decision-learning";
import { proposalsMissingDetails } from "./proposal-digest";

export function rankDecision<
	T extends {
		id: string;
		kind: string;
		project: string;
		urgency: string;
		decision: DecisionEnvelope | null;
	},
>(
	row: T,
	model: DecisionLearningModel | undefined,
	now: Date,
	context: Partial<LearningCandidate> = {},
) {
	return model
		? scoreLearning(
				{
					id: row.id,
					classId: row.decision?.classId ?? row.kind,
					projectId: row.project,
					urgency: row.urgency === "now" ? 1 : 0,
					protected: row.decision ? true : row.kind === "approval",
					lessons: row.decision?.lessons.map((l) => ({
						...l,
						classId: row.decision!.classId,
					})),
					...context,
				},
				model,
				now,
			)
		: { score: 0, factors: [], lessonIds: [] };
}

/** All surfaces rank the same context, including cards without an interaction row. */
export function rankDeckCard<
	T extends {
		id: string;
		kind: string;
		project: string;
		urgency: string;
		label: string;
		decision: DecisionEnvelope | null;
	},
>(
	row: T,
	model: DecisionLearningModel | undefined,
	now: Date,
	request?: {
		kind: string;
		dueAt?: string | null;
		metadata?: Record<string, unknown> | null;
	},
) {
	const m = request?.metadata;
	const ranked = rankDecision(row, model, now, {
		classId:
			row.decision?.classId ??
			(typeof m?.decisionClass === "string"
				? m.decisionClass
				: (request?.kind ?? row.kind)),
		dueAt: request?.dueAt,
		text: row.label,
		tediId: typeof m?.proposerTediId === "string" ? m.proposerTediId : null,
		source: typeof m?.source === "string" ? m.source : "decision_capture",
		channel: typeof m?.channel === "string" ? m.channel : undefined,
		personIds: typeof m?.personId === "string" ? [m.personId] : [],
	});
	const state = currentDeckCuration(m);
	const penalty =
		state &&
		!isCriticalDeckCard({
			...row,
			interaction: request
				? ({ request } as DeckCard["interaction"])
				: undefined,
		})
			? state.penalty
			: 0;
	return { ...ranked, score: ranked.score + penalty };
}

function rankedNoise(card: { interaction?: DeckCard["interaction"] }) {
	const state = currentDeckCuration(card.interaction?.request?.metadata);
	return Boolean(state && state.status === "open" && state.penalty < 0);
}

type FreshnessInput = {
	id?: string;
	kind?: string;
	label?: string;
	dueAt?: string | null;
	deadline?: string | null;
	actionable?: boolean;
	blocksCount?: number;
	blocksScore?: number;
	objective?: DeckCard["objective"];
	handled?: boolean;
	expired?: boolean;
	requestedAt?: string;
	score?: number;
	priority?: DeckPriority;
	decision?: DeckCard["decision"];
	interaction?: DeckCard["interaction"];
	workApproval?: DeckCard["workApproval"];
	runtimeApproval?: DeckCard["runtimeApproval"];
	factory?: { policyCritical?: boolean; score?: number };
};

function moneyEffect(card: FreshnessInput) {
	const effects = card.interaction?.request.metadata.protectedEffects;
	return (
		Boolean(card.decision?.protectedEffects.includes("money")) ||
		(Array.isArray(effects) && effects.includes("money"))
	);
}

/** The priority inputs a projected card carries, from its ask and its Work. */
export function deckCardPriorityInput(
	card: FreshnessInput,
	critical: boolean,
): DeckPriorityInput {
	const work = card.interaction?.sourceWork;
	const approvalWork = card.workApproval?.workItem;
	const metadataRisk = card.interaction?.request.metadata.riskLevel;
	const runtimeRisk = card.runtimeApproval?.payload.riskLevel;
	const triage = card.interaction?.request.metadata.triage;
	return {
		deadline: card.deadline ?? card.dueAt,
		workDeadline:
			work?.deadline ??
			work?.dueDate ??
			approvalWork?.deadline ??
			approvalWork?.dueDate,
		blocks: Math.max(
			card.blocksScore ?? 0,
			card.blocksCount ?? 0,
			work?.blocksCount ?? 0,
		),
		blocksRunning: work?.blocksRunning,
		urgent:
			approvalWork?.priority === "urgent" ||
			Boolean(
				card.runtimeApproval && isUrgentRuntimeApproval(card.runtimeApproval),
			),
		neededNow:
			!!triage &&
			typeof triage === "object" &&
			"urgency" in triage &&
			triage.urgency === "now",
		detailsOnly: Boolean(
			card.interaction && proposalsMissingDetails(card.interaction.request),
		),
		costs: moneyEffect(card),
		riskLevel:
			work?.riskLevel ??
			approvalWork?.riskLevel ??
			(typeof metadataRisk === "string"
				? metadataRisk
				: typeof runtimeRisk === "string"
					? runtimeRisk
					: null),
		critical,
		objective: card.objective,
		requestedAt: card.requestedAt,
		factoryScore: card.factory?.score,
		learnedScore: card.score,
	};
}

/** Sets the shared priority on every card; call again after blocked counts change. */
export function applyDeckPriority<T extends FreshnessInput>(
	cards: T[],
	now: Date,
	timeZone?: string,
): T[] {
	for (const card of cards)
		card.priority = deckPriority(
			deckCardPriorityInput(card, isCriticalDeckCard(card)),
			now,
			timeZone,
		);
	return cards;
}

/**
 * Settled asks go last; the rest order by band (Today, This week, Whenever),
 * then the shared priority score. The curator's NOISE label, the learned
 * score, the deadline and age only break ties.
 */
export function compareDecisionFreshness(
	a: FreshnessInput,
	b: FreshnessInput,
	now: Date,
	timeZone?: string,
	priorityOf: (card: FreshnessInput) => DeckPriority = (card) =>
		card.priority ??
		deckPriority(
			deckCardPriorityInput(card, isCriticalDeckCard(card)),
			now,
			timeZone,
		),
) {
	const due = (value?: string | null) =>
		value && Number.isFinite(Date.parse(value)) ? Date.parse(value) : Infinity;
	const aDue = due(a.deadline ?? a.dueAt);
	const bDue = due(b.deadline ?? b.dueAt);
	// Handled or expired asks wait for retirement at the end, never as overdue.
	const aSettled = Boolean(a.handled || a.expired || a.actionable === false);
	const bSettled = Boolean(b.handled || b.expired || b.actionable === false);
	return (
		Number(aSettled) - Number(bSettled) ||
		compareDeckPriority(priorityOf(a), priorityOf(b)) ||
		// Then the ranker's label: a card it called NOISE follows the rest.
		Number(rankedNoise(a)) - Number(rankedNoise(b)) ||
		(b.score ?? 0) - (a.score ?? 0) ||
		(aDue !== bDue ? aDue - bDue : 0) ||
		(Date.parse(b.requestedAt ?? "") || 0) -
			(Date.parse(a.requestedAt ?? "") || 0)
	);
}

/** Sorts in place, computing each card's critical policy, priority, curation noise, and timestamps once, not per comparison. */
export function sortByDecisionFreshness<T extends FreshnessInput>(
	cards: T[],
	now: Date,
	timeZone?: string,
): T[] {
	const meta = new Map<
		FreshnessInput,
		{
			settled: number;
			priority: DeckPriority;
			noise: number;
			dueMs: number;
			requestedMs: number;
		}
	>();
	for (const card of cards) {
		const dueValue = card.deadline ?? card.dueAt;
		const parsedDue = dueValue ? Date.parse(dueValue) : NaN;
		meta.set(card, {
			settled: Number(
				Boolean(card.handled || card.expired || card.actionable === false),
			),
			priority:
				card.priority ??
				deckPriority(
					deckCardPriorityInput(card, isCriticalDeckCard(card)),
					now,
					timeZone,
				),
			noise: Number(rankedNoise(card)),
			dueMs: Number.isFinite(parsedDue) ? parsedDue : Infinity,
			requestedMs: Date.parse(card.requestedAt ?? "") || 0,
		});
	}
	return cards.sort((a, b) => {
		const am = meta.get(a)!;
		const bm = meta.get(b)!;
		return (
			am.settled - bm.settled ||
			compareDeckPriority(am.priority, bm.priority) ||
			am.noise - bm.noise ||
			(b.score ?? 0) - (a.score ?? 0) ||
			(am.dueMs !== bm.dueMs ? am.dueMs - bm.dueMs : 0) ||
			bm.requestedMs - am.requestedMs
		);
	});
}
