import { describeCreditPool } from "./credit-pool-pacing";
import {
	type AllowanceCandidate,
	allowancePick,
	allowanceReceipt,
	forecastSurplus,
	percent,
	routeLabel,
	subscriptionTier,
} from "./routing-allowance";
import { randomStream } from "./routing-estimate";
import { ADAPTIVE_SUCCESS_MARGIN } from "./routing-mode";
import { routeShareKey } from "./routing-route";
import { createRouteScorer } from "./routing-score-evidence";
import type { RunnerProviders } from "../schemas/runner-policy";
import type {
	RoutingScore,
	ScoredChoice,
	ScoringChoice,
	ScoringOutcome,
} from "./routing-score-types";
import {
	DEFAULT_MAX_ROUTE_SHARE,
	type RoutingProfile,
} from "../schemas/routing-profile";
import {
	DEFAULT_ROUTING_PROFILE,
	routeEnabled,
	routeRefMatches,
} from "./routing-profile";

/** Fewer recent picks than this say nothing about one route's share. */
const MIN_SHARE_PICKS = 10;

/** With this many results of its own, a route is judged on them, not explored. */
const EXPLORED_ROUTE_RESULTS = 20;

/** Share of hard Work that may explore a surplus route below the usual margin. */
const HARD_EXPLORE_SHARE = 0.5;

/** Draws this close to the best draw count as a tie. */
const ROUTE_TIE_BAND = 0.03;

const points = (value: number) =>
	`${value > 0 ? "+" : ""}${Math.round(value * 100)} points`;

/** "82% of 40 similar results", or that the route has none yet. */
export function describeRouteResults(
	choice: Pick<ScoredChoice, "attempts" | "successRate">,
) {
	return choice.attempts && typeof choice.successRate === "number"
		? `${percent(choice.successRate)} of ${choice.attempts} similar results`
		: "no similar results yet";
}

function paceReason(choice: ScoringChoice, seed: string, now: number) {
	const pace = choice.pace;
	if (!pace) return null;
	const timeLeft = Math.min(
		1,
		Math.max(
			0,
			(Date.parse(pace.resetsAt) - now) / (pace.windowMinutes * 60_000),
		),
	);
	const allowance = pace.allowanceLeftPercent / 100;
	// Models sharing an allowance get the same pacing draw, independent of their quality draws.
	const provider = choice.provider ?? choice.tool;
	if (
		!(allowance < timeLeft) ||
		randomStream(`${seed}:pace:${provider}`)() < allowance / timeLeft
	)
		return null;
	const window = pace.windowMinutes === 10_080 ? "week" : "window";
	return `${provider} paced: ${percent(allowance)} left with ${percent(timeLeft)} of the ${window} to go`;
}

/**
 * Holds a route back while its model already has more than the profile's
 * share of the recent picks, so one model cannot take most of the Work
 * through several providers unless the profile allows it. Too few recent
 * picks say nothing about share.
 */
function shareReason(
	choice: ScoringChoice,
	picks: ReadonlyMap<string, number> | undefined,
	limit = DEFAULT_MAX_ROUTE_SHARE,
) {
	if (!picks || limit >= 1) return null;
	let total = 0;
	for (const count of picks.values()) total += count;
	const own = picks.get(routeShareKey(choice)) ?? 0;
	if (total < MIN_SHARE_PICKS || (own + 1) / (total + 1) <= limit) return null;
	return `${routeLabel(choice)} held: its model has ${percent(own / total)} of the last ${total} picks, past the ${percent(limit)} limit`;
}

function pickLadderRoute(
	ladder: NonNullable<RoutingProfile["escalationLadder"]>,
	request: NonNullable<Parameters<typeof pickRoute>[0]["escalation"]>,
	candidates: readonly (AllowanceCandidate & {
		choice: ScoredChoice & { expectedSuccess: number };
		allowancePace: string | null;
		paced: string | null;
		hasPacedAllowance: boolean;
		creditHold?: string;
	})[],
	allowancePacing: boolean,
	preferBudgetedCredits: boolean | undefined,
	now: number,
): RoutingScore {
	const previous = request.previous;
	const priorStep = previous
		? ladder.steps.findIndex((step) =>
				step.some((ref) => routeRefMatches(ref, previous.route)),
			)
		: -1;
	const step = Math.min(
		Math.max(0, priorStep) +
			Number(priorStep >= 0 && previous?.modelFailure === true),
		ladder.steps.length - 1,
	);
	const hard = ladder.hardStart;
	const canStartHard =
		request.hard &&
		hard &&
		(!previous ||
			(!previous.modelFailure && routeRefMatches(hard, previous.route)));
	const hardStart = canStartHard
		? candidates.find(
				({ choice, hasPacedAllowance, paced, creditHold }) =>
					hasPacedAllowance &&
					!paced &&
					!creditHold &&
					routeRefMatches(hard, choice),
			)
		: undefined;
	const allowed = candidates.filter(
		({ choice, allowancePace, creditHold }) =>
			!allowancePace &&
			!creditHold &&
			ladder.steps[step]!.some((ref) => routeRefMatches(ref, choice)),
	);
	const withinShare = allowed.filter(({ paced }) => !paced);
	const pool = withinShare.length ? withinShare : allowed;
	const bestSuccess = Math.max(
		...pool.map(({ choice }) => choice.expectedSuccess),
	);
	const comparable = pool.filter(
		({ choice }) =>
			choice.expectedSuccess >= bestSuccess - ADAPTIVE_SUCCESS_MARGIN,
	);
	let selected = hardStart ?? comparable[0];
	const paced =
		allowancePacing && !hardStart && pool.length
			? allowancePick(pool, request.hard, undefined, preferBudgetedCredits, now)
			: undefined;
	if (paced) selected = pool.find(({ choice }) => choice.key === paced.chosen);
	else if (!hardStart && selected) {
		for (const candidate of comparable) {
			const price = candidate.choice.expectedCostUsd;
			const current = selected.choice.expectedCostUsd;
			if (
				price !== null &&
				current !== null &&
				price / candidate.choice.expectedSuccess <
					current / selected.choice.expectedSuccess
			)
				selected = candidate;
		}
	}
	const label = hardStart
		? "Hard Work start within its paced allowance"
		: `Escalation step ${step + 1} of ${ladder.steps.length}`;
	const why = hardStart
		? ""
		: priorStep < 0
			? " Starting at the first step."
			: previous?.modelFailure
				? step > priorStep
					? " Advanced after an agent-attributed failure."
					: " The agent-attributed failure was on the last step."
				: " The prior Attempt did not establish a model-attributable failure.";
	const choice = selected?.choice;
	const cost = choice?.expectedCostUsd;
	return {
		chosen: choice?.key ?? null,
		fallback: choice ? null : "no_route",
		choices: candidates.map((candidate) => ({
			...candidate.choice,
			eligible: hardStart ? candidate === hardStart : pool.includes(candidate),
			...(allowancePacing ? allowanceReceipt(candidate.allowance) : {}),
		})),
		summary: paced
			? `${label}.${why} ${paced.summary}`
			: `${label}: ${choice ? routeLabel(choice) : "no eligible route at this step"}.${why}` +
				(cost == null || !choice
					? ""
					: ` Estimated $${cost.toPrecision(3)} per Attempt with ${percent(choice.expectedSuccess)} expected success.`),
		...paced?.headroom,
	};
}

/**
 * Draw once from each route's Beta posterior. A new route starts from
 * its model family's results, then all results if its family is new.
 *
 * A route's results are its organization-wide outcomes on the same harness,
 * provider, model and effort, from every runner. An outcome whose provider
 * is unknown (older Attempts) counts for every provider of that model. A
 * recorded t3 prefix is matched against the shapes the offered
 * route is recorded in, never guessed as an instance or a provider.
 *
 * The nightly routing calibration's offset for a route on this kind of Work
 * shifts the posterior's mean and keeps its weight of evidence.
 */
export function pickRoute(input: {
	/** Routes that can run now, in the runner's order. */
	choices: readonly ScoringChoice[];
	/** Use the first eligible route in configured order, regardless of outcomes. */
	preferConfiguredOrder?: boolean;
	escalation?: {
		hard: boolean;
		previous?: {
			route: Pick<ScoringChoice, "tool" | "model" | "effort">;
			modelFailure: boolean;
		};
	};
	/**
	 * Among routes within the success margin of the best, honor funded pools
	 * ordered before spare subscription allowance, then use allowance tiers.
	 * Replaces allowance draws and share limits.
	 */
	allowancePacing?: boolean;
	/** Hard Work, which a model's own allowance window is kept for. */
	hardWork?: boolean;
	/**
	 * Let a barely tried route whose allowance would go unused sit further below
	 * the best estimate. For first Attempts on Work other than Checks, where a
	 * retry can still use the strongest route.
	 */
	exploreSurplus?: boolean;
	/** Let policy-ranked daily credit pools compete more closely with metered routes for routine coding. */
	preferBudgetedCredits?: boolean;
	/** Results on this kind of Work. */
	outcomes: readonly ScoringOutcome[];
	/** Broader results for pricing routes with no spend in the matched sample. */
	costOutcomes?: readonly ScoringOutcome[];
	seed?: string;
	title?: string;
	now?: number;
	profile?: RoutingProfile;
	/** Project and owner preferences cannot revive routes the organization turned off. */
	organizationProfile?: RoutingProfile;
	/** The organization's providers, which say how a route's provider is named. */
	providers: RunnerProviders;
	/** Calibration offsets for this kind of Work, keyed by `routeLabel`. */
	calibration?: ReadonlyMap<string, number>;
	/** Recent picks per `routeShareKey`. A model past the profile's share limit waits. */
	recentPicks?: ReadonlyMap<string, number>;
}): RoutingScore {
	const profile = input.profile ?? DEFAULT_ROUTING_PROFILE;
	const runnable: ScoringChoice[] = [];
	const disabled: ScoringChoice[] = [];
	for (const choice of input.choices) {
		const allowed =
			routeEnabled(profile, choice) &&
			(!input.organizationProfile ||
				routeEnabled(input.organizationProfile, choice));
		(allowed ? runnable : disabled).push(choice);
	}
	const seed = input.seed ?? input.title ?? "";
	const now = input.now ?? Date.now();
	const recentPicks = input.recentPicks;
	const { allAttempts, score } = createRouteScorer({
		choices: input.choices,
		outcomes: input.outcomes,
		costOutcomes: input.costOutcomes,
		calibration: input.calibration,
		providers: input.providers,
		seed,
	});
	const candidates = runnable.map((choice) => {
		const { scored, draw, familyAttempts } = score(choice);
		const pool = choice.creditPool;
		const cost = scored.expectedCostUsd;
		const plan = choice.allowance;
		const chatGpt =
			input.allowancePacing &&
			plan?.subscription &&
			(plan.plan === "codex" ||
				choice.tool === "codex" ||
				choice.model?.startsWith("codex/"));
		const subscriptionHold =
			chatGpt &&
			(!plan.windows.length ||
				subscriptionTier(plan) > 1 ||
				plan.windows.some(
					(w) => w.state !== "within_pace" && w.state !== "expiring",
				))
				? `ChatGPT subscription held: ${plan.windows.length ? (plan.summary ?? plan.state ?? "missing allowance") : (plan.summary ?? "no weekly forecast")}`
				: undefined;
		// Claude allowance forecast to go unused at reset goes before credits.
		// ChatGPT keeps its own stricter pacing.
		const overShare = shareReason(choice, recentPicks, profile.maxRouteShare);
		const surplus =
			input.allowancePacing && !chatGpt && forecastSurplus(plan) && !overShare
				? {
						explore:
							input.exploreSurplus === true &&
							scored.attempts < EXPLORED_ROUTE_RESULTS &&
							(!input.hardWork ||
								randomStream(`${seed}:surplus`)() < HARD_EXPLORE_SHARE),
					}
				: undefined;
		const reservedHold =
			choice.reservedForHard && !input.hardWork && !surplus
				? `${routeLabel(choice)} reserved for hard Work${overShare ? `: ${overShare}` : ""}`
				: undefined;
		const creditHold =
			subscriptionHold ??
			reservedHold ??
			(pool &&
				(pool.constraint !== "available"
					? describeCreditPool(pool)
					: cost !== null &&
						  pool.remainingUsd !== null &&
						  cost > pool.remainingUsd
						? describeCreditPool(pool, "balance below estimated run cost")
						: pool.budget &&
							  cost !== null &&
							  pool.windowSpentUsd !== null &&
							  cost > pool.budget.usd - pool.windowSpentUsd
							? describeCreditPool(
									pool,
									"budget headroom below estimated run cost",
								)
							: undefined));
		// Allowance pacing replaces the pace draw with the runner's forecast.
		const allowancePace = input.allowancePacing
			? null
			: paceReason(choice, seed, now);
		return {
			// Absent keys, not undefined ones, so the stored receipt matches.
			choice: {
				...scored,
				...(pool && { creditPool: pool }),
				...(creditHold && { creditHold }),
			},
			creditHold,
			draw,
			allowancePace,
			hasPacedAllowance: input.allowancePacing
				? subscriptionTier(choice.allowance) <= 1
				: !!choice.pace && Date.parse(choice.pace.resetsAt) > now,
			paced: input.allowancePacing ? null : (allowancePace ?? overShare),
			familyAttempts,
			allowance: choice.allowance,
			runnerLoad: choice.runnerLoad,
			surplus,
		};
	});
	const runnableWithCredit = candidates.filter(
		(candidate) => !candidate.creditHold,
	);
	const eligible = runnableWithCredit.filter((candidate) => !candidate.paced);
	const creditHolds = [
		...new Set(
			candidates.flatMap(({ creditHold }) => (creditHold ? [creditHold] : [])),
		),
	];
	const choices = candidates.map(
		({ choice, paced, allowance, creditHold }) => ({
			...choice,
			eligible: !creditHold && (!paced || !eligible.length),
			...(input.allowancePacing ? allowanceReceipt(allowance) : {}),
		}),
	);
	if (!runnableWithCredit.length)
		return {
			chosen: null,
			fallback: "no_route",
			choices,
			summary:
				(creditHolds.length
					? `No route can run now. ${creditHolds.join(". ")}.`
					: input.choices.length
						? "No route can run now: the routing profile switches off every offered route."
						: "No route can run now.") +
				(disabled.length
					? ` Disabled by routing profile: ${disabled.map(routeLabel).join(", ")}.`
					: ""),
		};
	if (input.escalation && profile.escalationLadder)
		return pickLadderRoute(
			profile.escalationLadder,
			input.escalation,
			candidates,
			input.allowancePacing === true,
			input.preferBudgetedCredits,
			now,
		);
	type Candidate = (typeof candidates)[number];
	const cheaper = (best: Candidate, candidate: Candidate) => {
		const price = candidate.choice.expectedCostPerLandedUsd;
		const current = best.choice.expectedCostPerLandedUsd;
		return price !== null && current !== null && price < current
			? candidate
			: best;
	};
	const select = (pool: Candidate[]) => {
		if (!allAttempts) {
			const fallback = profile.defaultRoute;
			return (
				(fallback &&
					pool.find(({ choice }) => routeRefMatches(fallback, choice))) ||
				pool.reduce(cheaper)
			);
		}
		const top = pool.reduce((a, b) => (b.draw > a.draw ? b : a));
		const sampled = pool.find(({ draw }) => top.draw - draw <= ROUTE_TIE_BAND)!;
		// Compare prices using the success estimates. The random draw can
		// explore a route, but should not make similar routes look far apart.
		const floor = sampled.choice.expectedSuccess - ADAPTIVE_SUCCESS_MARGIN;
		return pool.reduce(
			(best, candidate) =>
				candidate.choice.expectedSuccess >= floor
					? cheaper(best, candidate)
					: best,
			sampled,
		);
	};
	if (input.allowancePacing) {
		const paced = allowancePick(
			runnableWithCredit,
			input.hardWork === true,
			profile.defaultRoute,
			input.preferBudgetedCredits,
			now,
		);
		return {
			basis: allAttempts ? "sampled" : "default_route",
			chosen: paced.chosen,
			fallback: null,
			summary:
				paced.summary +
				(creditHolds.length ? ` Held: ${creditHolds.join(". ")}.` : ""),
			...paced.headroom,
			choices,
		};
	}
	const original = select(runnableWithCredit);
	const pick = input.preferConfiguredOrder
		? (eligible[0] ?? runnableWithCredit[0]!)
		: eligible.length && eligible.length < runnableWithCredit.length
			? select(eligible)
			: original;
	const { choice, familyAttempts } = pick;
	const selectedIndex = candidates.indexOf(pick);
	const earlierSkips = input.preferConfiguredOrder
		? candidates
				.slice(0, selectedIndex)
				.flatMap((candidate) =>
					candidate.paced
						? [`${routeLabel(candidate.choice)}: ${candidate.paced}`]
						: [],
				)
		: [];
	const other = familyAttempts - choice.attempts;
	const results = (count: number) => (count === 1 ? "result" : "results");
	const evidence =
		choice.evidenceLevel === "all"
			? `${allAttempts} ${results(allAttempts)} across all routes`
			: `${choice.attempts} own${other > 0 ? ` + ${other} family` : ""} ${results(familyAttempts || choice.attempts)}${
					choice.attempts
						? ` (${choice.verifiedSuccesses} verified + ${choice.selfReportedSuccesses} self-reported successes)`
						: ""
				}`;
	const calibrated =
		typeof choice.calibrationOffset === "number"
			? ` (calibrated ${points(choice.calibrationOffset)})`
			: "";
	const summary = input.preferConfiguredOrder
		? `Configured route order selected ${routeLabel(choice)} as the first eligible route.` +
			(earlierSkips.length
				? ` Skipped earlier routes: ${earlierSkips.join("; ")}.`
				: "") +
			(disabled.length
				? ` Disabled by routing profile: ${disabled.map(routeLabel).join(", ")}.`
				: "")
		: allAttempts
			? `sampled: ${routeLabel(choice)}, ${percent(choice.expectedSuccess)} expected${calibrated} from ${evidence}`
			: `starting route: ${routeLabel(choice)}, no results yet`;
	const price = choice.expectedCostUsd;
	const pricedSummary =
		price === null
			? summary
			: input.preferConfiguredOrder
				? `${summary} Estimated cost is $${price.toPrecision(3)} per run.`
				: `${summary}, about $${price.toPrecision(3)} per run`;
	const fullSummary =
		!input.preferConfiguredOrder && pick !== original && original.paced
			? `${pricedSummary} (${original.paced})`
			: pricedSummary;
	return {
		basis: allAttempts ? "sampled" : "default_route",
		chosen: choice.key,
		fallback: null,
		choices,
		summary:
			(creditHolds.length ? `${creditHolds.join(". ")}. ` : "") +
			`${fullSummary}${/\.$/.test(fullSummary) ? "" : "."} ${describeLandedCosts(choices)}`,
	};
}

const LANDED_COST_ROUTES = 8;

/** "Cost per landed Work: codex a $0.49; codex b $3.33 plan share; codex c unknown (no results yet)." */
export function describeLandedCosts(
	choices: readonly Pick<
		ScoredChoice,
		| "tool"
		| "model"
		| "effort"
		| "expectedCostPerLandedUsd"
		| "costUnknownReason"
		| "costBasis"
		| "attempts"
		| "pricedAttempts"
	>[],
) {
	const ranked = [...choices].sort(
		(a, b) =>
			(a.expectedCostPerLandedUsd ?? Infinity) -
			(b.expectedCostPerLandedUsd ?? Infinity),
	);
	const parts = ranked.slice(0, LANDED_COST_ROUTES).map((choice) => {
		const cost = choice.expectedCostPerLandedUsd;
		if (cost === null || cost === undefined)
			return `${routeLabel(choice)} unknown (${
				choice.costUnknownReason === "unpriced_results"
					? `none of ${choice.attempts} results priced`
					: "no results yet"
			})`;
		const coverage =
			choice.attempts &&
			choice.pricedAttempts !== undefined &&
			choice.pricedAttempts < choice.attempts
				? `, ${choice.pricedAttempts} of ${choice.attempts} results priced`
				: "";
		return `${routeLabel(choice)} $${cost.toPrecision(3)}${
			choice.costBasis === "subscription_share" ? " plan share" : ""
		}${coverage}`;
	});
	const more = ranked.length - parts.length;
	return `Cost per landed Work: ${parts.join("; ")}${more > 0 ? `; ${more} more` : ""}.`;
}
