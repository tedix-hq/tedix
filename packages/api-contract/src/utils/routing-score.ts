import type * as z from "zod";
import type {
	AllowanceWindowForecast,
	RouteAllowanceState,
} from "../schemas/allowance-forecast";
import type { CreditPoolReading } from "../schemas/runner-providers";
import { describeCreditPool } from "./credit-pool-pacing";
import { ADAPTIVE_SUCCESS_MARGIN } from "./routing-mode";
import {
	offeredRouteIdentity,
	type RouteIdentity,
	routeIdentity,
	t3RouteRecorded,
	vendorModelName,
} from "./routing-route";
import type { RunnerProviders } from "../schemas/runner-policy";
import type {
	RoutingScoreSchema,
	ScoredRoutingChoiceSchema,
} from "../schemas/routing-mode";
import {
	DEFAULT_MAX_ROUTE_SHARE,
	type RoutingProfile,
} from "../schemas/routing-profile";
import {
	DEFAULT_ROUTING_PROFILE,
	routeEnabled,
	routeRefMatches,
} from "./routing-profile";

/** Weight of the prior, in equivalent route results. */
export const MIN_ROUTE_RESULTS = 5;

/** Fewer recent picks than this say nothing about one route's share. */
const MIN_SHARE_PICKS = 10;

/** Draws this close to the best draw count as a tie. */
const ROUTE_TIE_BAND = 0.03;

/** A calibration offset never moves an estimate past these bounds. */
const CALIBRATED_SUCCESS_FLOOR = 0.05;
const CALIBRATED_SUCCESS_CEILING = 0.95;

/**
 * Shift an estimated success by a calibration offset. The shift stops at the
 * floor or ceiling, and never moves an estimate already beyond one further out.
 */
export function calibrateEstimate(estimate: number, offset: number) {
	if (!offset) return estimate;
	const shifted = estimate + offset;
	return offset > 0
		? Math.min(shifted, Math.max(estimate, CALIBRATED_SUCCESS_CEILING))
		: Math.max(shifted, Math.min(estimate, CALIBRATED_SUCCESS_FLOOR));
}

/** One runnable tool, provider, model and effort, as the picker sees it. */
export interface ScoringChoice {
	key: string;
	tool: string;
	model: string | null;
	effort: string | null;
	/** The runner's provider key for this route ("opencode/azure", "codex"). */
	provider?: string | null;
	/** Configured or plan-derived per-Attempt USD cost used when outcomes lack settled spend. */
	unitCost?: number | null;
	/** Whether the route spends metered credits or a subscription plan's allowance. */
	costBasis?: "metered_rate" | "subscription_share";
	creditPool?: CreditPoolReading;
	pace?: {
		allowanceLeftPercent: number;
		resetsAt: string;
		windowMinutes: number;
	};
	/** The runner's allowance forecast; subscription routes without one count as missing. */
	allowance?: ChoiceAllowance;
}

/** A route's allowance as the picker weighs it. */
export interface ChoiceAllowance {
	subscription: boolean;
	/** Names the plan in briefings, such as "claudeAgent". */
	plan?: string;
	state: RouteAllowanceState | null;
	summary: string | null;
	windows: readonly Pick<
		AllowanceWindowForecast,
		| "window"
		| "state"
		| "todaySharePercent"
		| "forecastTodayPercent"
		| "attemptPercent"
		| "modelSpecific"
	>[];
	/** A metered route's reported credit balance; without one it is not credit-backed. */
	credits?: { balanceUsd: number; dailySpendUsd: number | null };
}

/** Recorded results for one tool, model and effort on a kind of Work. */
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
	/** Succeeded or landed without verification, and not reworked later. */
	successes: number;
	/** Succeeded, or landed and later confirmed by a Check, review or approval. */
	verifiedSuccesses?: number;
	/** Landed but not yet confirmed or refuted; weighted below a verified success. */
	selfReportedSuccesses?: number;
	weightedAttempts: number;
	weightedSuccesses: number;
	/** Reported spend over all Attempts, in micro-USD. */
	costMicros: number;
	/** Attempts whose spend was reported. */
	pricedAttempts: number;
	/** Summed wall time of the Attempts that recorded one, in ms. */
	wallTimeMs?: number;
	/** Attempts that recorded a wall time. */
	timedAttempts?: number;
	/** Failures kept out of `attempts`: dispatch, infrastructure or unknown cause. */
	excludedFailures?: ExcludedFailures;
}

type ExcludedFailures = NonNullable<ScoredChoice["excludedFailures"]>;

type RouteSettings = Pick<
	ScoringOutcome,
	"tool" | "model" | "effort" | "provider"
>;

export type ScoredChoice = z.infer<typeof ScoredRoutingChoiceSchema>;

export type RoutingScore = z.infer<typeof RoutingScoreSchema>;

const effortOf = (settings: Pick<RouteSettings, "effort">) =>
	settings.effort ?? "model-default";

const percent = (value: number) => `${Math.round(value * 100)}%`;
const points = (value: number) =>
	`${value > 0 ? "+" : ""}${Math.round(value * 100)} points`;

export const routeLabel = (
	route: Pick<ScoringChoice, "tool" | "model" | "effort">,
) => [route.tool, route.model, route.effort].filter(Boolean).join(" ");

/** "82% of 40 similar results", or that the route has none yet. */
export function describeRouteResults(
	choice: Pick<ScoredChoice, "attempts" | "successRate">,
) {
	return choice.attempts && typeof choice.successRate === "number"
		? `${percent(choice.successRate)} of ${choice.attempts} similar results`
		: "no similar results yet";
}

function modelFamily(model: string | null) {
	// gpt-6.3-astra → gpt-astra, us.anthropic.claude-opus-5-5 → claude-opus.
	return model
		? vendorModelName(model.toLowerCase()).replace(
				/[-_.:]v?\d+(?=[-_.:]|$)/g,
				"",
			)
		: "";
}

/** FNV-1a seed and Mulberry32. Keep draws off both endpoints for log and power. */
function randomStream(seed: string) {
	let state = 0x811c9dc5;
	for (let i = 0; i < seed.length; i++)
		state = Math.imul(state ^ seed.charCodeAt(i), 0x01000193);
	return () => {
		state = (state + 0x6d2b79f5) | 0;
		let t = Math.imul(state ^ (state >>> 15), state | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return (((t ^ (t >>> 14)) >>> 0) + 0.5) / 2 ** 32;
	};
}

/** Marsaglia and Tsang's gamma sampler, including fractional prior counts below one. */
function gamma(shape: number, random: () => number): number {
	if (shape < 1) return gamma(shape + 1, random) * random() ** (1 / shape);
	const d = shape - 1 / 3;
	const c = 1 / Math.sqrt(9 * d);
	for (;;) {
		const x =
			Math.sqrt(-2 * Math.log(random())) * Math.cos(2 * Math.PI * random());
		const v = (1 + c * x) ** 3;
		if (v > 0 && Math.log(random()) < (x * x) / 2 + d * (1 - v + Math.log(v)))
			return d * v;
	}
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
 * What a pick counts toward for the share limit: the vendor's model, the
 * same on every harness and provider (Bedrock and Claude Agent Sonnet are
 * one model), or the tool when the route leaves the model to it.
 */
export function routeShareKey(route: Pick<ScoringChoice, "tool" | "model">) {
	return route.model
		? `model:${vendorModelName(route.model.toLowerCase())}`
		: `tool:${route.tool}`;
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
			? allowancePick(pool, request.hard)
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
	 * Among routes within the success margin of the best, use subscription
	 * allowance within its forecast pace, then credits. Replaces configured
	 * order, allowance draws and share limits.
	 */
	allowancePacing?: boolean;
	/** Hard Work, which a model's own allowance window is kept for. */
	hardWork?: boolean;
	/** Results on this kind of Work. */
	outcomes: readonly ScoringOutcome[];
	/** Broader results for pricing routes with no spend in the matched sample. */
	costOutcomes?: readonly ScoringOutcome[];
	seed?: string;
	title?: string;
	now?: number;
	profile?: RoutingProfile;
	/** The organization's providers, which say how a route's provider is named. */
	providers: RunnerProviders;
	/** Calibration offsets for this kind of Work, keyed by `routeLabel`. */
	calibration?: ReadonlyMap<string, number>;
	/** Recent picks per `routeShareKey`. A model past the profile's share limit waits. */
	recentPicks?: ReadonlyMap<string, number>;
}): RoutingScore {
	const profile = input.profile ?? DEFAULT_ROUTING_PROFILE;
	const identities = new Map<object, RouteIdentity>(
		input.choices.map((choice) => [
			choice,
			offeredRouteIdentity(choice, input.providers),
		]),
	);
	const identityOf = (settings: RouteSettings) => {
		let identity = identities.get(settings);
		if (!identity) {
			identity = routeIdentity(settings, input.providers);
			identities.set(settings, identity);
		}
		return identity;
	};
	const same = (row: RouteSettings, choice: ScoringChoice) => {
		const sameTool = row.tool !== null && row.tool === choice.tool;
		if (choice.model === null) return sameTool;
		if (!sameTool || effortOf(row) !== effortOf(choice)) return false;
		if (choice.tool === "t3" && row.model)
			return t3RouteRecorded(
				{ model: choice.model, provider: choice.provider },
				row.model,
				row.provider,
			);
		if (row.provider && choice.provider && row.provider !== choice.provider)
			return false;
		const offered = identityOf(choice);
		const past = identityOf(row);
		return (
			offered.model === past.model &&
			(offered.provider === past.provider ||
				offered.provider === null ||
				past.provider === null)
		);
	};
	const runnable = input.choices.filter((choice) =>
		routeEnabled(profile, choice),
	);
	const disabled = input.choices.filter(
		(choice) => !routeEnabled(profile, choice),
	);
	const seed = input.seed ?? input.title ?? "";
	const now = input.now ?? Date.now();
	const recentPicks = input.recentPicks;
	const emptyPool = () => ({
		attempts: 0,
		weightedAttempts: 0,
		weightedSuccesses: 0,
	});
	const all = emptyPool();
	const addOutcome = (pool: typeof all, row: ScoringOutcome) => {
		pool.attempts += row.attempts;
		pool.weightedAttempts += row.weightedAttempts;
		pool.weightedSuccesses += row.weightedSuccesses;
	};
	const families = new Map<string, typeof all>();
	for (const row of input.outcomes) {
		addOutcome(all, row);
		const family = modelFamily(row.model);
		if (!family || !row.attempts) continue;
		const pool = families.get(family) ?? emptyPool();
		addOutcome(pool, row);
		families.set(family, pool);
	}
	const candidates = runnable.map((choice) => {
		const route = emptyPool();
		let successes = 0;
		let verifiedSuccesses = 0;
		let selfReportedSuccesses = 0;
		let costMicros = 0;
		let pricedAttempts = 0;
		const excluded: ExcludedFailures = {
			dispatch: 0,
			infrastructure: 0,
			unknown: 0,
		};
		for (const row of input.outcomes) {
			if (!same(row, choice)) continue;
			addOutcome(route, row);
			successes += row.successes;
			verifiedSuccesses += row.verifiedSuccesses ?? row.successes;
			selfReportedSuccesses += row.selfReportedSuccesses ?? 0;
			costMicros += row.costMicros;
			pricedAttempts += row.pricedAttempts;
			for (const key of ["dispatch", "infrastructure", "unknown"] as const)
				excluded[key] += row.excludedFailures?.[key] ?? 0;
		}
		const ownPricedAttempts = pricedAttempts;
		let wallTimeMs = 0;
		let timedAttempts = 0;
		for (const row of input.outcomes)
			if (row.timedAttempts && same(row, choice)) {
				wallTimeMs += row.wallTimeMs ?? 0;
				timedAttempts += row.timedAttempts;
			}
		const excludedCount =
			excluded.dispatch + excluded.infrastructure + excluded.unknown;
		if (!pricedAttempts && input.costOutcomes !== input.outcomes) {
			for (const row of input.costOutcomes ?? []) {
				if (!row.pricedAttempts || !same(row, choice)) continue;
				costMicros += row.costMicros;
				pricedAttempts += row.pricedAttempts;
			}
		}
		if (!timedAttempts && input.costOutcomes !== input.outcomes)
			for (const row of input.costOutcomes ?? [])
				if (row.timedAttempts && same(row, choice)) {
					wallTimeMs += row.wallTimeMs ?? 0;
					timedAttempts += row.timedAttempts;
				}
		const unitCost =
			typeof choice.unitCost === "number" &&
			Number.isFinite(choice.unitCost) &&
			choice.unitCost >= 0
				? choice.unitCost
				: null;
		const family = families.get(modelFamily(choice.model));
		const prior = family ?? all;
		const mean = (prior.weightedSuccesses + 1) / (prior.weightedAttempts + 2);
		const { attempts, weightedAttempts, weightedSuccesses } = route;
		let alpha = MIN_ROUTE_RESULTS * mean + weightedSuccesses;
		let beta =
			MIN_ROUTE_RESULTS * (1 - mean) + (weightedAttempts - weightedSuccesses);
		const estimate = alpha / (alpha + beta);
		const offset = input.calibration?.get(routeLabel(choice)) ?? 0;
		const expectedSuccess = calibrateEstimate(estimate, offset);
		if (expectedSuccess !== estimate) {
			const weight = alpha + beta;
			alpha = expectedSuccess * weight;
			beta = (1 - expectedSuccess) * weight;
		}
		const expectedCostUsd = pricedAttempts
			? costMicros / pricedAttempts / 1_000_000
			: unitCost;
		const scored = {
			key: choice.key,
			tool: choice.tool,
			model: choice.model,
			effort: choice.effort,
			route: identityOf(choice),
			attempts,
			successes,
			verifiedSuccesses,
			selfReportedSuccesses,
			successRate: attempts ? successes / attempts : null,
			...(excludedCount > 0 && {
				rawSuccessRate: successes / (attempts + excludedCount),
				excludedFailures: excluded,
			}),
			expectedSuccess,
			...(expectedSuccess !== estimate && {
				uncalibratedSuccess: estimate,
				calibrationOffset: offset,
			}),
			evidenceLevel: attempts
				? "route"
				: family
					? "family"
					: all.attempts
						? "all"
						: "none",
			expectedCostUsd,
			// Failed runs are in the per-run mean; dividing by the success
			// estimate counts the retries a landing takes.
			expectedCostPerLandedUsd:
				expectedCostUsd === null ? null : expectedCostUsd / expectedSuccess,
			pricedAttempts: ownPricedAttempts,
			...(expectedCostUsd === null && {
				costUnknownReason: attempts ? "unpriced_results" : "no_results",
			}),
			...(choice.costBasis && { costBasis: choice.costBasis }),
			costSource: pricedAttempts ? "measured" : "none",
			expectedDurationMs: timedAttempts
				? Math.round(wallTimeMs / timedAttempts)
				: null,
			measured: attempts > 0,
		} satisfies ScoredChoice;
		const pool = choice.creditPool;
		const cost = scored.expectedCostUsd;
		const creditHold =
			pool &&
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
						: undefined);
		// Key the stream by route so filtering or reordering the menu cannot redraw it.
		const random = randomStream(`${seed}:route:${choice.key}`);
		const a = gamma(alpha, random);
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
			draw: a / (a + gamma(beta, random)),
			allowancePace,
			hasPacedAllowance: input.allowancePacing
				? subscriptionTier(choice.allowance) <= 1
				: !!choice.pace && Date.parse(choice.pace.resetsAt) > now,
			paced: input.allowancePacing
				? null
				: (allowancePace ??
					shareReason(choice, recentPicks, profile.maxRouteShare)),
			familyAttempts: family?.attempts ?? 0,
			allowance: choice.allowance,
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
		if (!all.attempts) {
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
		const paced = allowancePick(runnableWithCredit, input.hardWork === true);
		return {
			basis: all.attempts ? "sampled" : "default_route",
			chosen: paced.chosen,
			fallback: null,
			summary:
				(creditHolds.length ? `${creditHolds.join(". ")}. ` : "") +
				paced.summary,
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
			? `${all.attempts} ${results(all.attempts)} across all routes`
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
		: all.attempts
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
		basis: all.attempts ? "sampled" : "default_route",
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

type AllowanceCandidate = {
	choice: Pick<
		ScoredChoice,
		| "key"
		| "tool"
		| "model"
		| "effort"
		| "expectedCostUsd"
		| "expectedCostPerLandedUsd"
		| "expectedDurationMs"
	> & { expectedSuccess: number; creditPool?: CreditPoolReading };
	allowance?: ChoiceAllowance;
};

/** Credit routes this close to the lowest cost per landed Work compete on measured run time. */
const COST_TIE_SHARE = 0.2;

const spareWindow = (window: Pick<AllowanceWindowForecast, "state">): boolean =>
	window.state === "within_pace" || window.state === "expiring";

/**
 * A subscription route's tier: 0 would expire unused, 1 within today's
 * pace, 4 ahead of pace, 6 exhausted, stale or missing. Other routes are 5.
 */
function subscriptionTier(allowance: ChoiceAllowance | undefined) {
	if (!allowance?.subscription) return 5;
	return allowance.state === "expiring"
		? 0
		: allowance.state === "within_pace"
			? 1
			: allowance.state === "ahead_of_pace"
				? 4
				: 6;
}

/**
 * Credit left for this run: the provider's available pool balance, else the
 * configured startup credits after today's spend; null when neither is reported.
 */
function creditLeft({ allowance, choice }: AllowanceCandidate) {
	const pool = choice.creditPool;
	if (pool?.constraint === "available" && pool.remainingUsd !== null)
		return pool.remainingUsd;
	return allowance?.credits
		? allowance.credits.balanceUsd - (allowance.credits.dailySpendUsd ?? 0)
		: null;
}

/**
 * Lower tiers win among comparable routes: subscription allowance that would
 * expire, then allowance within today's pace, then credits whose reported
 * balance covers this run's expected cost (2 within their pace, 3 ahead), then
 * subscription allowance ahead of pace, then metered routes without verified
 * credit for the run. A stale, missing or exhausted reading comes last.
 */
function allowanceTier(candidate: AllowanceCandidate) {
	const { allowance, choice } = candidate;
	if (allowance?.subscription) return subscriptionTier(allowance);
	const left = creditLeft(candidate);
	const cost = choice.expectedCostUsd;
	if (left === null || cost === null || left < cost) return 5;
	return allowance?.state === "credits_ahead_of_pace" ? 3 : 2;
}

const TIER_REASON = [
	"its subscription allowance would otherwise expire unused at reset",
	"its subscription allowance is within today's forecast pace",
	"no comparable subscription route has allowance within today's pace, so it uses credits within their pace whose balance covers this run",
	"no comparable subscription route has allowance within today's pace, so it uses credits whose balance covers this run, though they run ahead of their pace",
	"no comparable route has allowance within today's pace or verified credits for this run, so it uses subscription allowance ahead of pace",
	"no comparable route has spendable subscription allowance or verified credits for this run",
	"no comparable route has a fresh subscription reading or verified credits for this run",
];

/** Points of today's share left after the forecast and one measured run; larger is safer. */
function todaySlack(allowance: ChoiceAllowance | undefined) {
	return Math.min(
		...(allowance?.windows ?? []).map(
			(window) =>
				window.todaySharePercent -
				(window.forecastTodayPercent ?? 0) -
				(window.attemptPercent ?? 0),
		),
	);
}

/**
 * A model's own window (such as "Weekly · Fable") is spent on hard Work, or
 * when it would otherwise expire: 1 then, -1 on other Work, 0 without one.
 */
function dedicatedFit(allowance: ChoiceAllowance | undefined, hard: boolean) {
	const own = (allowance?.windows ?? []).filter(
		(window) => window.modelSpecific && spareWindow(window),
	);
	if (!own.length) return 0;
	return hard || own.some((window) => window.state === "expiring") ? 1 : -1;
}

const costPerLanded = ({ choice }: AllowanceCandidate) =>
	choice.expectedCostPerLandedUsd ?? Number.POSITIVE_INFINITY;

const durationPerLanded = ({ choice }: AllowanceCandidate) =>
	typeof choice.expectedDurationMs === "number"
		? choice.expectedDurationMs / choice.expectedSuccess
		: Number.POSITIVE_INFINITY;

function allowanceReceipt(allowance: ChoiceAllowance | undefined) {
	return allowance
		? {
				allowance: {
					state: allowance.state ?? "unreported",
					summary: allowance.summary,
				},
			}
		: {};
}

function describeAllowance(candidate: AllowanceCandidate, hard: boolean) {
	const { allowance } = candidate;
	if (allowance?.subscription)
		return `${(allowance.state ?? "missing").replaceAll("_", " ")}${
			dedicatedFit(allowance, hard) < 0 ? ", own window kept for hard Work" : ""
		}`;
	const tier = allowanceTier(candidate);
	return tier === 2
		? "credits"
		: tier === 3
			? "credits ahead of pace"
			: creditLeft(candidate) === null
				? "credits, balance not reported"
				: candidate.choice.expectedCostUsd === null
					? "credits, run cost unknown"
					: "credits below this run's cost";
}

const minutes = (ms: number) => `${Math.max(1, Math.round(ms / 60_000))} min`;

/**
 * Among routes within the success margin of the best, take the lowest
 * allowance tier. Subscription routes then prefer a model's own window when
 * the Work fits it and the most slack in today's share; credit routes prefer
 * the lowest cost per landed Work, and the fastest measured run among those
 * within `COST_TIE_SHARE` of it.
 */
function allowancePick(
	candidates: readonly AllowanceCandidate[],
	hard: boolean,
) {
	const best = Math.max(
		...candidates.map(({ choice }) => choice.expectedSuccess),
	);
	const floor = best - ADAPTIVE_SUCCESS_MARGIN;
	const comparable = candidates.filter(
		({ choice }) => choice.expectedSuccess >= floor,
	);
	const tier = Math.min(...comparable.map(allowanceTier));
	const pool = comparable.filter(
		(candidate) => allowanceTier(candidate) === tier,
	);
	const cheapest = Math.min(...pool.map(costPerLanded));
	const pick =
		tier <= 1
			? [...pool].sort(
					(left, right) =>
						dedicatedFit(right.allowance, hard) -
							dedicatedFit(left.allowance, hard) ||
						todaySlack(right.allowance) - todaySlack(left.allowance) ||
						right.choice.expectedSuccess - left.choice.expectedSuccess,
				)[0]!
			: pool
					.filter(
						(candidate) =>
							costPerLanded(candidate) <= cheapest * (1 + COST_TIE_SHARE),
					)
					.sort(
						(left, right) =>
							durationPerLanded(left) - durationPerLanded(right) ||
							costPerLanded(left) - costPerLanded(right) ||
							right.choice.expectedSuccess - left.choice.expectedSuccess,
					)[0]!;
	const fit =
		tier <= 1 && dedicatedFit(pick.allowance, hard) > 0
			? hard
				? "; its model's own window has headroom for this hard Work"
				: "; its model's own window would otherwise expire"
			: "";
	const duration = pick.choice.expectedDurationMs;
	const speed =
		tier >= 2 && typeof duration === "number"
			? costPerLanded(pick) > cheapest
				? ` Measured runs take about ${minutes(duration)}, faster than a cheaper comparable route within ${percent(COST_TIE_SHARE)} of its cost.`
				: ` Measured runs take about ${minutes(duration)}.`
			: "";
	const spare = ({ allowance }: AllowanceCandidate) =>
		subscriptionTier(allowance) <= 1;
	const headroomWindows = (list: readonly AllowanceCandidate[]) => [
		...new Set(
			list.flatMap(({ choice, allowance }) =>
				(allowance?.windows ?? [])
					.filter(spareWindow)
					.map((window) =>
						`${allowance?.plan ?? choice.tool} ${window.window}`.slice(0, 200),
					),
			),
		),
	];
	const onSubscription = pick.allowance?.subscription === true;
	// Headroom on a comparable route was avoidable credit spend; headroom only
	// on routes below the success margin was not.
	const skipped = onSubscription
		? []
		: headroomWindows(comparable.filter(spare));
	const belowMargin = onSubscription
		? []
		: headroomWindows(
				candidates.filter(
					(candidate) => !comparable.includes(candidate) && spare(candidate),
				),
			);
	const others = candidates
		.filter((candidate) => candidate !== pick)
		.slice(0, 4)
		.map((candidate) =>
			candidate.choice.expectedSuccess < floor
				? `${routeLabel(candidate.choice)}: ${percent(candidate.choice.expectedSuccess)} expected success, below ${percent(floor)}`
				: `${routeLabel(candidate.choice)}: ${describeAllowance(candidate, hard)}`,
		);
	const price = pick.choice.expectedCostUsd;
	const detail = pick.allowance?.summary
		? ` (${pick.allowance.summary.slice(0, 200)})`
		: "";
	return {
		chosen: pick.choice.key,
		summary:
			`Allowance pacing chose ${routeLabel(pick.choice)}: ${TIER_REASON[tier]}${fit}${detail}.` +
			(price === null ? "" : ` About $${price.toPrecision(3)} per run.`) +
			speed +
			(others.length ? ` Others: ${others.join("; ")}.` : ""),
		headroom: {
			...(skipped.length > 0 && {
				subscriptionHeadroomSkipped: skipped.slice(0, 16),
			}),
			...(belowMargin.length > 0 && {
				subscriptionHeadroomBelowMargin: belowMargin.slice(0, 16),
			}),
		},
	};
}
