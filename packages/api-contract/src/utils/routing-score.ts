import type * as z from "zod";
import type {
	ResolvedRoutingMode,
	RoutingMode,
	RoutingScoreSchema,
	ScoredRoutingChoiceSchema,
} from "../schemas/routing-mode";
import { ROUTING_MIN_ATTEMPTS } from "./routing-mode";

/**
 * How much a Work Item matters. High priority or high risk is important;
 * urgent priority or critical risk is critical. Everything else is routine.
 */
export type RoutingImportance = "routine" | "important" | "critical";

export function routingImportance(work: {
	priority?: string | null;
	risk?: string | null;
}): RoutingImportance {
	if (work.priority === "urgent" || work.risk === "critical") return "critical";
	if (work.priority === "high" || work.risk === "high") return "important";
	return "routine";
}

/** Important and critical Work runs only on frontier choices. */
export function needsFrontier(importance: RoutingImportance) {
	return importance !== "routine";
}

/**
 * A menu choice counts as frontier when its owner marks it so. Menus that
 * mark none fall back to their "hard" difficulty tier.
 */
export function isFrontierChoice(
	choice: { frontier?: boolean; difficulty?: string } | undefined,
	menuMarksFrontier: boolean,
) {
	if (!choice) return false;
	return menuMarksFrontier
		? choice.frontier === true
		: choice.difficulty === "hard";
}

/**
 * The minimum expected success a choice needs, per mode and importance.
 * Economy uses the owner's success floor for routine Work.
 */
export function routingBar(
	mode: Pick<ResolvedRoutingMode, "mode" | "economySuccessFloor">,
	importance: RoutingImportance,
): number {
	const bars: Record<RoutingMode, Record<RoutingImportance, number>> = {
		adaptive: { routine: 0.7, important: 0.85, critical: 0.9 },
		quality: { routine: 0.8, important: 0.9, critical: 0.95 },
		economy: {
			routine: mode.economySuccessFloor,
			important: Math.max(mode.economySuccessFloor, 0.85),
			critical: Math.max(mode.economySuccessFloor, 0.9),
		},
	};
	return bars[mode.mode][importance];
}

/**
 * What one success is worth in USD when weighed against cost. Routine Work
 * is worth little, so cost decides among choices that clear the bar; for
 * important Work success dominates.
 */
export function successValueUsd(
	mode: RoutingMode,
	importance: RoutingImportance,
): number {
	const base = { routine: 2, important: 20, critical: 100 }[importance];
	const factor = { adaptive: 1, quality: 3, economy: 0.5 }[mode];
	return base * factor;
}

/** Share of routine low and medium risk Work sent to another choice to keep estimates current. */
export const ROUTING_EXPLORATION_SHARE: Record<RoutingMode, number> = {
	adaptive: 0.1,
	quality: 0.05,
	economy: 0.15,
};

/** Outcomes older than the recent window count at this weight. */
export const OLDER_OUTCOME_WEIGHT = 0.5;
/** Days in the recent window that counts in full. */
export const RECENT_OUTCOME_DAYS = 7;
/** Pseudo-attempts at the pooled success rate that temper small samples. */
const PRIOR_ATTEMPTS = 2;

const EFFORT_RANK: Record<string, number> = {
	none: 0,
	minimal: 1,
	low: 2,
	medium: 3,
	"model-default": 3,
	high: 4,
	xhigh: 5,
	max: 6,
};
const DIFFICULTY_RANK: Record<string, number> = {
	mechanical: 0,
	general: 1,
	hard: 2,
};

/** One offered tool, model and effort, as the scorer sees it. */
export interface ScoringChoice {
	key: string;
	tool: string;
	model: string | null;
	effort: string | null;
	frontier: boolean;
	difficulty?: string;
	/** Configured or plan-derived per-Attempt USD cost used when outcomes lack settled spend. */
	unitCost?: number | null;
	pacePressure?: number;
	allowanceLeftPercent?: number | null;
	fastFailureRisk?: number;
}

/** Recorded outcomes for one tool, model and effort on a kind of Work. */
export interface ScoringOutcome {
	tool: string | null;
	model: string | null;
	effort: string | null;
	attempts: number;
	/** Attempts weighted by recency. */
	weightedAttempts: number;
	/** Succeeded and not reworked later, weighted by recency. */
	weightedVerified: number;
	/** Reported spend over all Attempts, in micro-USD. */
	costMicros: number;
	/** Attempts whose spend was reported. */
	pricedAttempts: number;
}

export type ScoredChoice = z.infer<typeof ScoredRoutingChoiceSchema>;

export type RoutingScore = z.infer<typeof RoutingScoreSchema>;

function normalizeChoiceModel(
	tool: string | null,
	model: string | null | undefined,
): string | null {
	if (!model) return null;
	if (tool === "thread-host") {
		const slash = model.indexOf("/");
		if (slash > 0 && slash < model.length - 1) return model.slice(slash + 1);
	}
	return model;
}

const sameSettings = (
	a: { tool: string | null; model: string | null; effort: string | null },
	b: { tool: string | null; model: string | null; effort: string | null },
) =>
	a.tool === b.tool &&
	((a.model ?? null) === (b.model ?? null) ||
		normalizeChoiceModel(a.tool, a.model) ===
			normalizeChoiceModel(b.tool, b.model)) &&
	(a.effort ?? null) === (b.effort ?? null);

function strength(choice: ScoringChoice) {
	const tier = choice.frontier
		? 3
		: (DIFFICULTY_RANK[choice.difficulty ?? ""] ?? 1);
	return tier * 10 + (EFFORT_RANK[choice.effort ?? "model-default"] ?? 3);
}

const percent = (value: number) => `${Math.round(value * 100)}%`;
const usd = (value: number | null) =>
	value === null ? "unknown cost" : `$${value.toFixed(2)} per attempt`;
const label = (choice: Pick<ScoringChoice, "tool" | "model" | "effort">) =>
	`${choice.tool}${choice.model ? ` ${choice.model}` : ""}${choice.effort ? ` (${choice.effort})` : ""}`;

/** Log of a Marsaglia–Tsang gamma draw. Small shapes can underflow in linear space. */
function sampleLogGamma(shape: number, random: () => number): number {
	if (shape < 1)
		return sampleLogGamma(shape + 1, random) + Math.log1p(-random()) / shape;
	const d = shape - 1 / 3;
	const c = 1 / Math.sqrt(9 * d);
	for (;;) {
		const x =
			Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
		const root = 1 + c * x;
		if (root <= 0) continue;
		const v = root ** 3;
		if (Math.log(1 - random()) < (x * x) / 2 + d * (1 - v + Math.log(v)))
			return Math.log(d * v);
	}
}

/**
 * Score each offered choice as expected success times what success is worth,
 * minus expected cost, and pick the best one that clears the importance bar.
 *
 * Expected success is recency-weighted verified success (succeeded and not
 * reworked later), tempered toward the pooled rate of the offered choices.
 * Outcomes on similar Work are used when a choice has enough of them;
 * otherwise outcomes on the same kind of Work. Important and critical Work
 * considers frontier choices only. Routine Work whose last Attempt failed
 * moves up one step from that choice. Within the exploration share, sample
 * verified success from the same posterior, including unmeasured choices.
 * Outside that share, thin evidence leaves the choice to Jev.
 */
export function scoreRoutingChoices(input: {
	choices: readonly ScoringChoice[];
	similar: readonly ScoringOutcome[];
	sameKind: readonly ScoringOutcome[] | null;
	mode: Pick<ResolvedRoutingMode, "mode" | "economySuccessFloor">;
	priority?: string | null;
	risk?: string | null;
	/** Stable Work bucket in [0, 1), with the retuned policy share if configured. */
	exploration?: { bucket: number; share?: number; random?: () => number };
	/** The most recent earlier Attempt on this Work that did not succeed. */
	lastFailure?: {
		tool: string | null;
		model: string | null;
		effort: string | null;
	} | null;
}): RoutingScore {
	const importance = routingImportance(input);
	const bar = routingBar(input.mode, importance);
	const value = successValueUsd(input.mode.mode, importance);
	const frontierFloor = needsFrontier(importance);
	const explorationShare = frontierFloor
		? 0
		: Math.min(
				ROUTING_EXPLORATION_SHARE[input.mode.mode],
				input.exploration?.share ?? 1,
			);
	const pooled = [...input.similar, ...(input.sameKind ?? [])].reduce(
		(acc, row) => ({
			n: acc.n + row.weightedAttempts,
			s: acc.s + row.weightedVerified,
		}),
		{ n: 0, s: 0 },
	);
	const prior = (pooled.s + 1) / (pooled.n + 2);
	const outcomeFor = (choice: ScoringChoice) => {
		// A tool offered without a menu runs its own default model and effort,
		// so every recorded setting of that tool counts toward it.
		const find = (rows: readonly ScoringOutcome[] | null) => {
			const matching = rows?.filter((row) =>
				choice.model === null
					? row.tool === choice.tool
					: sameSettings(row, choice),
			);
			if (!matching?.length) return undefined;
			return matching.reduce((sum, row) => ({
				...sum,
				attempts: sum.attempts + row.attempts,
				weightedAttempts: sum.weightedAttempts + row.weightedAttempts,
				weightedVerified: sum.weightedVerified + row.weightedVerified,
				costMicros: sum.costMicros + row.costMicros,
				pricedAttempts: sum.pricedAttempts + row.pricedAttempts,
			}));
		};
		const similar = find(input.similar);
		if (similar && similar.attempts >= ROUTING_MIN_ATTEMPTS)
			return { row: similar, source: "similar" as const };
		const kind = find(input.sameKind);
		if (kind && kind.attempts >= ROUTING_MIN_ATTEMPTS)
			return { row: kind, source: "kind" as const };
		const partial = similar ?? kind;
		return partial
			? { row: partial, source: "none" as const }
			: { row: null, source: "none" as const };
	};
	const failed = input.lastFailure
		? input.choices.find((choice) => sameSettings(choice, input.lastFailure!))
		: undefined;
	const escalate =
		!frontierFloor && failed
			? (() => {
					const floor = strength(failed);
					const stronger = input.choices.filter(
						(choice) => choice !== failed && strength(choice) > floor,
					);
					if (!stronger.length) return null;
					const step = Math.min(...stronger.map(strength));
					return new Set(
						stronger
							.filter((choice) => strength(choice) === step)
							.map((choice) => choice.key),
					);
				})()
			: null;

	const draft = input.choices.map((choice) => {
		const { row, source } = outcomeFor(choice);
		const n = row?.weightedAttempts ?? 0;
		const s = row?.weightedVerified ?? 0;
		const alpha = s + PRIOR_ATTEMPTS * prior;
		const expectedSuccess = alpha / (n + PRIOR_ATTEMPTS);
		const expectedCostUsd =
			row && row.pricedAttempts > 0
				? row.costMicros / row.pricedAttempts / 1_000_000
				: typeof choice.unitCost === "number" &&
					  Number.isFinite(choice.unitCost) &&
					  choice.unitCost >= 0
					? choice.unitCost
					: null;
		const eligible =
			(!frontierFloor || choice.frontier) &&
			(escalate ? escalate.has(choice.key) : true);
		return {
			alpha,
			beta: n - s + PRIOR_ATTEMPTS * (1 - prior),
			key: choice.key,
			tool: choice.tool,
			model: choice.model,
			effort: choice.effort,
			frontier: choice.frontier,
			attempts: row?.attempts ?? 0,
			weightedAttempts: Math.round(n * 100) / 100,
			expectedSuccess: Math.round(expectedSuccess * 1000) / 1000,
			// Prefer headroom without pricing an unreported allowance as exhausted.
			capacityCost:
				value *
				(0.1 *
					Math.max(
						choice.pacePressure ?? 0,
						1 - (choice.allowanceLeftPercent ?? 100) / 100,
					) +
					(choice.fastFailureRisk ?? 0)),
			expectedCostUsd,
			costSource:
				row && row.pricedAttempts > 0
					? source === "similar"
						? ("similar" as const)
						: ("measured" as const)
					: ("none" as const),
			measured: source !== "none",
			source,
			eligible,
			clearsBar: expectedSuccess >= bar,
		};
	});
	// Unknown cost counts as the dearest known one, so silence is not cheap.
	const knownCosts = draft
		.map((choice) => choice.expectedCostUsd)
		.filter((cost): cost is number => cost !== null);
	const unknownCost = knownCosts.length ? Math.max(...knownCosts) : 0;
	const choices: ScoredChoice[] = draft.map(
		({ alpha, beta, capacityCost, ...choice }) => ({
			...choice,
			score:
				Math.round(
					(choice.expectedSuccess * value -
						(choice.expectedCostUsd ?? unknownCost) -
						capacityCost) *
						1000,
				) / 1000,
		}),
	);
	const byScore = (a: ScoredChoice, b: ScoredChoice) =>
		b.score - a.score || b.expectedSuccess - a.expectedSuccess;
	const eligible = choices.filter((choice) => choice.eligible);
	const base = {
		importance,
		bar,
		successValueUsd: value,
		frontierFloor,
		explorationShare,
		escalatedFrom: escalate && failed ? label(failed) : null,
		choices,
	};
	const weighed = `${importance} Work, bar ${percent(bar)}, success worth $${value}`;
	if (!eligible.length)
		return {
			...base,
			chosen: null,
			fallback: "no_frontier_choice",
			summary: `No eligible frontier choice is offered for ${weighed}.`,
		};
	if (
		(input.risk === "low" || input.risk === "medium") &&
		input.exploration &&
		input.exploration.bucket < explorationShare
	) {
		const random = input.exploration.random ?? Math.random;
		let best = -Infinity;
		let pick = eligible[0]!;
		// Compare beta draws in log-odds space: log(Gamma(alpha)) - log(Gamma(beta)).
		for (const [index, choice] of draft.entries()) {
			if (!choice.eligible) continue;
			const sampled =
				sampleLogGamma(choice.alpha, random) -
				sampleLogGamma(choice.beta, random);
			if (sampled > best) {
				best = sampled;
				pick = choices[index]!;
			}
		}
		return {
			...base,
			chosen: pick.key,
			explored: true,
			fallback: null,
			summary: `Clef explored ${label(pick)} for ${importance} Work. It sampled verified success across ${eligible.length} eligible choices. Expected success ${percent(pick.expectedSuccess)} from ${pick.attempts} recorded attempts. Exploration share ${percent(explorationShare)}.`,
		};
	}
	// A step up after a failure goes ahead on judgment when the stronger
	// choice is not measured yet; otherwise only measured choices are picked.
	const measured = eligible.filter((choice) => choice.measured);
	const pool = measured.length ? measured : escalate ? eligible : [];
	if (!pool.length) {
		const total = choices.reduce((sum, choice) => sum + choice.attempts, 0);
		return {
			...base,
			chosen: null,
			fallback: "thin_data",
			summary: `Too few verified outcomes to score (${total} recorded attempts across ${choices.length} choices; each needs ${ROUTING_MIN_ATTEMPTS}) for ${weighed}.`,
		};
	}
	const clearing = pool.filter((choice) => choice.clearsBar);
	const pick = (clearing.length ? clearing : pool).sort(byScore)[0]!;
	const cost =
		pick.expectedCostUsd === null
			? `unknown cost (counted as $${unknownCost.toFixed(2)})`
			: usd(pick.expectedCostUsd);
	const sample = pick.measured
		? `${pick.attempts} attempts on ${pick.source === "similar" ? "similar" : "the same kind of"} Work`
		: "not measured yet";
	const escalation = base.escalatedFrom
		? ` Stepped up from ${base.escalatedFrom} after it failed.`
		: "";
	const verdict = clearing.length
		? `clears the ${percent(bar)} bar`
		: pick.measured
			? `is below the ${percent(bar)} success floor (no measured choice clears it)`
			: "is an unmeasured step up after a failed attempt";
	return {
		...base,
		chosen: pick.key,
		fallback: null,
		summary:
			`${label(pick)}: expected success ${percent(pick.expectedSuccess)} (${sample}) ${verdict} for ${importance} Work; ${cost}; score ${pick.score.toFixed(2)} with success worth $${value}. Weighed ${pool.length} of ${choices.length} choices${frontierFloor ? " under the frontier floor" : ""}.${escalation}`.slice(
				0,
				600,
			),
	};
}
