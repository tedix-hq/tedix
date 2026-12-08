import type * as z from "zod";
import {
	offeredRouteIdentity,
	type RouteIdentity,
	routeIdentity,
	threadHostRouteRecorded,
} from "./routing-route";
import type {
	ResolvedRoutingMode,
	RoutingMode,
	RoutingRung,
	RoutingScoreSchema,
	ScoredRoutingChoiceSchema,
} from "../schemas/routing-mode";
import type { RoutingProfile } from "../schemas/routing-profile";
import { DEFAULT_ROUTING_PROFILE } from "./routing-profile";

export type RoutingImportance = "routine" | "important" | "critical";

const importanceOrder = ["routine", "important", "critical"] as const;

export function routingImportance(
	work: { priority?: string | null; risk?: string | null },
	profile = DEFAULT_ROUTING_PROFILE,
	stored?: { priority: string; risk: string } | null,
): RoutingImportance {
	const priorities: Partial<Record<string, RoutingImportance>> =
		profile.priorityImportance;
	const risks: Partial<Record<string, RoutingImportance>> =
		profile.riskImportance;
	return importanceOrder[
		Math.max(
			...[
				priorities[work.priority ?? ""],
				risks[work.risk ?? ""],
				priorities[stored?.priority ?? ""],
				risks[stored?.risk ?? ""],
			].map((value) =>
				Math.max(0, importanceOrder.indexOf(value ?? "routine")),
			),
		)
	]!;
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
	profile = DEFAULT_ROUTING_PROFILE,
): number {
	const bar = profile.successBars[mode.mode][importance];
	return mode.mode === "economy"
		? Math.max(mode.economySuccessFloor, bar)
		: bar;
}

/**
 * What one success is worth in USD when weighed against cost. Routine Work
 * is worth little, so cost decides among choices that clear the bar; for
 * important Work success dominates.
 */
export function successValueUsd(
	mode: RoutingMode,
	importance: RoutingImportance,
	profile = DEFAULT_ROUTING_PROFILE,
): number {
	return profile.successValuesUsd[importance] * profile.modeFactors[mode];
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
	/** The runner's provider key for this route ("opencode/azure", "codex"). */
	provider?: string | null;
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
	/**
	 * The provider key the runner recorded ("opencode-team/azure"). It keeps
	 * two provider instances serving the same model apart; older Attempts
	 * record none and count for any provider of their model.
	 */
	provider?: string | null;
	attempts: number;
	/** Attempts weighted by recency. */
	weightedAttempts: number;
	/** Succeeded and not reworked later, weighted by recency. */
	weightedVerified: number;
	/** Reported spend over all Attempts, in micro-USD. */
	costMicros: number;
	/** Attempts whose spend was reported. */
	pricedAttempts: number;
	/** Attempts that stopped to ask a person. */
	personAskAttempts?: number;
}

type RouteSettings = Pick<
	ScoringOutcome,
	"tool" | "model" | "effort" | "provider"
>;

export type ScoredChoice = z.infer<typeof ScoredRoutingChoiceSchema>;

export type RoutingScore = z.infer<typeof RoutingScoreSchema>;

const effortOf = (settings: Pick<RouteSettings, "effort">) =>
	settings.effort ?? "model-default";

function modelFamily(model: string | null): string | null {
	if (!model) return null;
	// Keep the major generation (gpt-6, gemini-3) or the named series
	// (claude-opus, claude-sonnet) while dropping version and variant suffixes.
	return (
		model.match(/^(claude-(?:opus|sonnet|haiku))(?:-|$)/)?.[1] ??
		model.match(/^([a-z][a-z0-9-]*?-\d+)(?:[.-]|$)/)?.[1] ??
		model
	);
}

const evidenceLabels = {
	route: "exact harness, provider and model",
	model: "same model and effort on any provider",
	family: "model family",
	all: "all routes",
	none: "no recorded outcomes",
};

export function describeRoutingEvidence(choice: ScoredChoice): string {
	if (!choice.evidenceLevel || choice.evidenceLevel === "none")
		return evidenceLabels.none;
	return `${evidenceLabels[choice.evidenceLevel]}, ${choice.attempts} pooled attempts`;
}

function tally(rows: readonly ScoringOutcome[]) {
	let attempts = 0;
	let weightedAttempts = 0;
	let weightedVerified = 0;
	let costMicros = 0;
	let pricedAttempts = 0;
	let personAskAttempts = 0;
	for (const row of rows) {
		attempts += row.attempts;
		weightedAttempts += row.weightedAttempts;
		weightedVerified += row.weightedVerified;
		costMicros += row.costMicros;
		pricedAttempts += row.pricedAttempts;
		personAskAttempts += row.personAskAttempts ?? 0;
	}
	return {
		attempts,
		weightedAttempts,
		weightedVerified,
		costMicros,
		pricedAttempts,
		personAskAttempts,
	};
}

function shrink(row: ReturnType<typeof tally>, prior: number) {
	return (
		(row.weightedVerified + PRIOR_ATTEMPTS * prior) /
		(row.weightedAttempts + PRIOR_ATTEMPTS)
	);
}

function strength(choice: ScoringChoice) {
	const difficulty = DIFFICULTY_RANK[choice.difficulty ?? ""] ?? 1;
	const tier = (choice.frontier ? 3 : 0) + difficulty;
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
 * Estimate recency-weighted verified success by shrinking from all routes
 * through the model family to the model and effort. The exact route makes a
 * smaller adjustment, while spend and capacity stay specific to each route.
 * Exploration samples from a beta distribution with the pooled mean.
 * If neither decider picks, Clef can score the strongest eligible settings.
 *
 * Important and critical Work climbs a ladder instead of running a weak pick
 * or picking nothing: stronger frontier settings than the best one tried or
 * measured, then one run whose result a second agent checks, then one run
 * that splits the Work into smaller Work Items, and only then the owner.
 */
export function scoreRoutingChoices(input: {
	choices: readonly ScoringChoice[];
	similar: readonly ScoringOutcome[];
	/** Inclusive of similar outcomes when present. */
	sameKind: readonly ScoringOutcome[] | null;
	mode: Pick<ResolvedRoutingMode, "mode" | "economySuccessFloor">;
	priority?: string | null;
	risk?: string | null;
	storedLabels?: { priority: string; risk: string } | null;
	profile?: RoutingProfile;
	/** Stable Work bucket in [0, 1), with the retuned policy share if configured. */
	exploration?: { bucket: number; share?: number; random?: () => number };
	stepUp?: boolean;
	/** The most recent earlier Attempt on this Work that did not succeed. */
	lastFailure?: RouteSettings | null;
	failedSettings?: readonly RouteSettings[];
	/** Ladder rungs earlier failed Attempts on this Work ran. */
	usedRungs?: readonly string[];
}): RoutingScore {
	const profile = input.profile ?? DEFAULT_ROUTING_PROFILE;
	const importance = routingImportance(input, profile, input.storedLabels);
	const bar = routingBar(input.mode, importance, profile);
	const value = successValueUsd(input.mode.mode, importance, profile);
	const frontierFloor = needsFrontier(importance);
	const explorationShare = frontierFloor
		? 0
		: Math.min(
				ROUTING_EXPLORATION_SHARE[input.mode.mode],
				input.exploration?.share ?? 1,
			);
	const rows = input.sameKind ?? input.similar;
	// Offered routes name their provider instance; recorded settings resolve
	// on their own, so the same history counts the same way on any menu.
	const identities = new Map<object, RouteIdentity>(
		input.choices.map((choice) => [choice, offeredRouteIdentity(choice)]),
	);
	const identityOf = (settings: RouteSettings) => {
		let identity = identities.get(settings);
		if (!identity) {
			identity = routeIdentity(settings);
			identities.set(settings, identity);
		}
		return identity;
	};
	// One route is a harness, provider, model and effort. Recorded settings
	// whose provider is unknown (older Attempts) match any. A recorded
	// thread-host prefix is matched against the shapes the offered route is
	// recorded in, never guessed as an instance or a provider.
	const same = (choice: ScoringChoice, recorded: RouteSettings) => {
		if (
			choice.tool !== recorded.tool ||
			effortOf(choice) !== effortOf(recorded)
		)
			return false;
		if (choice.tool === "thread-host" && choice.model && recorded.model)
			return threadHostRouteRecorded(
				{ model: choice.model, provider: choice.provider },
				recorded.model,
			);
		const offered = identityOf(choice);
		const past = identityOf(recorded);
		return (
			offered.model === past.model &&
			(offered.provider === past.provider ||
				offered.provider === null ||
				past.provider === null)
		);
	};
	const outcomeFor = (choice: ScoringChoice) => {
		const model = identityOf(choice).model;
		const family = modelFamily(model);
		// With no explicit model, the tool's history is the best available
		// description of the settings it runs on its own.
		const matchesRoute = (row: ScoringOutcome) =>
			model === null ? row.tool === choice.tool : same(choice, row);
		const similarRoute = tally(input.similar.filter(matchesRoute));
		const kindRoute = input.sameKind
			? tally(rows.filter(matchesRoute))
			: similarRoute;
		const route = similarRoute.attempts ? similarRoute : kindRoute;
		const cost = similarRoute.pricedAttempts ? similarRoute : kindRoute;

		// The same model pools across harnesses and providers, so a newly
		// discovered provider starts from that model's record.
		const sameModel: ScoringOutcome[] = [];
		const sameFamily: ScoringOutcome[] = [];
		const other: ScoringOutcome[] = [];
		for (const row of rows) {
			const rowModel = identityOf(row).model;
			if (
				model === null
					? matchesRoute(row)
					: rowModel === model && effortOf(row) === effortOf(choice)
			)
				sameModel.push(row);
			else if (family !== null && modelFamily(rowModel) === family)
				sameFamily.push(row);
			else other.push(row);
		}
		// Each outcome enters the prior hierarchy once. A route can then move
		// the shared estimate at most a tenth of the way toward its own rate.
		const global = tally(other);
		const related = tally(sameFamily);
		const shared = tally(sameModel);
		const baseline = shrink(shared, shrink(related, shrink(global, 0.5)));
		const expectedSuccess =
			model === null
				? baseline
				: baseline + 0.1 * (shrink(route, baseline) - baseline);
		const evidenceLevel = route.attempts
			? "route"
			: shared.attempts
				? "model"
				: related.attempts
					? "family"
					: global.attempts
						? "all"
						: "none";
		const evidence = shared.attempts
			? shared
			: related.attempts
				? related
				: global;
		return {
			expectedSuccess,
			evidenceLevel,
			evidence,
			ownerAskRate: route.attempts
				? route.personAskAttempts / route.attempts
				: 0,
			cost,
			similarCost: similarRoute.pricedAttempts > 0,
		} as const;
	};
	const lastFailure = input.lastFailure;
	const failed = lastFailure
		? input.choices.find((choice) => same(choice, lastFailure))
		: undefined;
	const failures = input.failedSettings ?? (lastFailure ? [lastFailure] : []);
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

	const stepUpChoices =
		input.stepUp && !frontierFloor
			? input.choices.filter(
					(choice) =>
						(!frontierFloor || choice.frontier) &&
						(!input.lastFailure || !same(choice, input.lastFailure)) &&
						(!failed || strength(choice) > strength(failed)),
				)
			: undefined;
	const strongest = stepUpChoices?.reduce(
		(max, choice) => Math.max(max, strength(choice)),
		-Infinity,
	);
	const stepUpKeys =
		stepUpChoices &&
		new Set(
			stepUpChoices
				.filter((choice) => strength(choice) === strongest)
				.map((choice) => choice.key),
		);

	const draft = input.choices.map((choice) => {
		const {
			expectedSuccess,
			evidenceLevel,
			evidence,
			cost,
			similarCost,
			ownerAskRate,
		} = outcomeFor(choice);
		const concentration = evidence.weightedAttempts + PRIOR_ATTEMPTS;
		const expectedCostUsd =
			cost.pricedAttempts > 0
				? cost.costMicros / cost.pricedAttempts / 1_000_000
				: typeof choice.unitCost === "number" &&
					  Number.isFinite(choice.unitCost) &&
					  choice.unitCost >= 0
					? choice.unitCost
					: null;
		const eligible =
			(!frontierFloor ||
				(choice.frontier &&
					!failures.some((failure) => same(choice, failure)))) &&
			((stepUpKeys ?? escalate)?.has(choice.key) ?? true);
		return {
			alpha: expectedSuccess * concentration,
			beta: (1 - expectedSuccess) * concentration,
			key: choice.key,
			tool: choice.tool,
			model: choice.model,
			effort: choice.effort,
			route: identityOf(choice),
			frontier: choice.frontier,
			attempts: evidence.attempts,
			weightedAttempts: Math.round(evidence.weightedAttempts * 100) / 100,
			evidenceLevel,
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
			...(profile.ownerQuestionUsd > 0 && {
				expectedOwnerQuestionCostUsd: ownerAskRate * profile.ownerQuestionUsd,
			}),
			costSource: similarCost
				? ("similar" as const)
				: cost.pricedAttempts
					? ("measured" as const)
					: ("none" as const),
			measured: evidenceLevel !== "none",
			source:
				evidenceLevel === "none"
					? ("none" as const)
					: input.sameKind
						? ("kind" as const)
						: ("similar" as const),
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
						(choice.expectedOwnerQuestionCostUsd ?? 0) -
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
		escalatedFrom: (stepUpKeys || escalate) && failed ? label(failed) : null,
		choices,
	};
	const weighed = `${importance} Work, bar ${percent(bar)}, success worth $${value}`;
	const measured = eligible.filter(
		(choice) =>
			choice.measured && (!frontierFloor || choice.evidenceLevel !== "all"),
	);
	if (
		frontierFloor &&
		(lastFailure || !measured.some((choice) => choice.clearsBar))
	) {
		const ranks = new Map(
			input.choices.map((choice) => [choice.key, strength(choice)]),
		);
		const rank = (choice: ScoredChoice) => ranks.get(choice.key)!;
		const strongestFirst = (a: ScoredChoice, b: ScoredChoice) =>
			rank(b) - rank(a) || byScore(a, b);
		// A failed setting stays the baseline after it leaves the menu: the
		// same model keeps its tier, an unknown one counts as the top tier.
		const failedRank = !lastFailure
			? null
			: failed
				? strength(failed)
				: strength({
						...(input.choices.find(
							(choice) =>
								choice.tool === lastFailure.tool &&
								identityOf(choice).model === identityOf(lastFailure).model,
						) ??
							input.choices
								.filter((choice) => choice.frontier)
								.sort((a, b) => strength(b) - strength(a))[0] ?? {
								frontier: true,
							}),
						effort: lastFailure.effort,
					} as ScoringChoice);
		const candidates =
			failedRank === null
				? eligible
				: eligible.filter((choice) => rank(choice) > failedRank);
		// Only an estimate from this exact model and effort sets the bar to
		// beat. A setting never tried borrows its family's rate, which says
		// nothing about whether the stronger setting would do better.
		const best = measured
			.filter(
				(choice) =>
					choice.evidenceLevel === "route" || choice.evidenceLevel === "model",
			)
			.sort(byScore)[0];
		const clearing = measured
			.filter((choice) => candidates.includes(choice) && choice.clearsBar)
			.sort(byScore)[0];
		const stronger = candidates.filter(
			(choice) => failedRank !== null || !best || rank(choice) > rank(best),
		);
		const pick = clearing ?? stronger.sort(strongestFirst)[0];
		const priorRoute = lastFailure
			? label({
					...lastFailure,
					tool: lastFailure.tool ?? "the previous route",
				})
			: best
				? label(best)
				: null;
		const why = lastFailure
			? `${priorRoute} failed`
			: best
				? `${label(best)} was below the ${percent(bar)} bar at ${percent(best.expectedSuccess)} expected success`
				: "too few verified outcomes to score the offered frontier routes";
		const expected = (choice: ScoredChoice) =>
			measured.includes(choice)
				? `Measured expected success: ${percent(choice.expectedSuccess)}.`
				: "Selected on judgment without enough measured outcomes.";
		if (pick) {
			return {
				...base,
				escalatedFrom: priorRoute,
				chosen: pick.key,
				fallback: null,
				rung: "stronger_settings",
				summary:
					`Step-up rung used stronger frontier settings. Chose ${label(pick)} for ${importance} Work because ${why}. ${expected(pick)}`.slice(
						0,
						500,
					),
			};
		}
		const frontier = choices.filter((choice) => choice.frontier);
		if (!frontier.length)
			return {
				...base,
				chosen: null,
				fallback: "no_frontier_choice",
				summary:
					`Frontier step-up unavailable for ${importance} Work. No frontier settings are offered. ${why}.`.slice(
						0,
						500,
					),
			};
		const used = new Set(input.usedRungs ?? []);
		const exhausted = `No stronger frontier settings remain for ${importance} Work: ${why}.`;
		const climb = (
			rung: RoutingRung,
			choice: ScoredChoice | null,
			summary: string,
		): RoutingScore => ({
			...base,
			escalatedFrom: priorRoute,
			chosen: choice?.key ?? null,
			fallback: choice ? null : "below_success_floor",
			rung,
			summary: summary.slice(0, 500),
		});
		// Neither later rung reruns a setting that already failed this Work:
		// on the frontier floor, eligible choices are exactly the frontier
		// settings no earlier Attempt failed on. A rung with none left is
		// skipped rather than repeated.
		const reviewed = used.has("reviewer")
			? null
			: [...eligible].sort(byScore)[0];
		if (reviewed)
			return climb(
				"reviewer",
				reviewed,
				`Reviewer rung: ${exhausted} Chose ${label(reviewed)}; a second agent checks the result before the Work completes. Expected success ${percent(reviewed.expectedSuccess)} (${describeRoutingEvidence(reviewed)}).`,
			);
		const splitter = used.has("split")
			? null
			: [...eligible].sort(strongestFirst)[0];
		if (splitter)
			return climb(
				"split",
				splitter,
				`Split rung: ${exhausted} A reviewed run was already tried. Chose ${label(splitter)} to split the remaining outcome into smaller Work Items instead of delivering it whole.`,
			);
		const skipped = (["reviewer", "split"] as const).filter(
			(rung) => !used.has(rung),
		);
		return climb(
			"owner",
			null,
			`Owner rung: ${exhausted} ${
				skipped.length
					? `Every offered frontier setting already failed, so no ${skipped.map((rung) => (rung === "reviewer" ? "reviewed run" : "split")).join(" or ")} can run without repeating one.`
					: "Stronger settings, a reviewed run and a split were already tried."
			} The owner decides how this Work continues.`,
		);
	}
	if (!eligible.length)
		return {
			...base,
			chosen: null,
			fallback: "no_frontier_choice",
			summary: input.stepUp
				? `No stronger eligible settings are offered for ${weighed}.`
				: `No eligible frontier choice is offered for ${weighed}.`,
		};
	if (
		!input.stepUp &&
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
			summary: `Clef explored ${label(pick)} for ${importance} Work. It sampled verified success across ${eligible.length} eligible choices. Expected success ${percent(pick.expectedSuccess)} (${describeRoutingEvidence(pick)}). Exploration share ${percent(explorationShare)}.`,
		};
	}
	// A step up after a failure goes ahead on judgment when the stronger
	// choice is not measured yet; otherwise only measured choices are picked.
	const pool = measured.length
		? measured
		: stepUpKeys || escalate
			? eligible
			: [];
	if (!pool.length) {
		return {
			...base,
			chosen: null,
			fallback: "thin_data",
			summary: `No recorded outcomes to score for ${weighed}.`,
		};
	}
	const clearing = pool.filter((choice) => choice.clearsBar);
	const pick = (clearing.length ? clearing : pool).sort(byScore)[0]!;
	const cost =
		pick.expectedCostUsd === null
			? `unknown cost (counted as $${unknownCost.toFixed(2)})`
			: usd(pick.expectedCostUsd);
	const questionCost =
		pick.expectedOwnerQuestionCostUsd === undefined
			? ""
			: `; $${pick.expectedOwnerQuestionCostUsd.toFixed(2)} expected owner interruption cost`;
	const sample = describeRoutingEvidence(pick);
	const stepUpNote = input.stepUp
		? "Step-up rung: strongest eligible model tier and effort after Clef and Jev returned no route. "
		: "";
	const escalation =
		!input.stepUp && base.escalatedFrom
			? ` Stepped up from ${base.escalatedFrom} after it failed.`
			: "";
	const verdict = clearing.length
		? `clears the ${percent(bar)} bar`
		: pick.measured
			? `is below the ${percent(bar)} success floor (no measured choice clears it)`
			: "is an unmeasured step up";
	return {
		...base,
		chosen: pick.key,
		fallback: null,
		summary:
			`${stepUpNote}${label(pick)}: expected success ${percent(pick.expectedSuccess)} (${sample}) ${verdict} for ${importance} Work; ${cost}${questionCost}; score ${pick.score.toFixed(2)} with success worth $${value}. Weighed ${pool.length} of ${choices.length} choices${frontierFloor ? " under the frontier floor" : ""}.${escalation}`.slice(
				0,
				600,
			),
	};
}
