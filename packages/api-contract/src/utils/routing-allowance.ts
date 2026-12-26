import type * as z from "zod";
import type {
	AllowanceWindowForecast,
	RouteAllowanceState,
} from "../schemas/allowance-forecast";
import type { ScoredRoutingChoiceSchema } from "../schemas/routing-mode";
import type { RoutingRouteRef } from "../schemas/routing-profile";
import type { CreditPoolReading } from "../schemas/runner-providers";
import { ADAPTIVE_SUCCESS_MARGIN } from "./routing-mode";
import { routeRefMatches } from "./routing-profile";

type ScoredChoice = z.infer<typeof ScoredRoutingChoiceSchema>;

export const effortOf = (settings: Pick<ScoredChoice, "effort">) =>
	settings.effort ?? "model-default";

export const percent = (value: number) => `${Math.round(value * 100)}%`;

export const routeLabel = (
	route: Pick<ScoredChoice, "tool" | "model" | "effort">,
) => [route.tool, route.model, route.effort].filter(Boolean).join(" ");

/** A route's allowance as the picker weighs it. */
export interface ChoiceAllowance {
	subscription: boolean;
	/** Names the plan in briefings, such as "claudeAgent". */
	plan?: string;
	/** Picks in the past day, including runs still open from earlier. */
	planPicks?: number;
	state: RouteAllowanceState | null;
	summary: string | null;
	windows: readonly (Pick<
		AllowanceWindowForecast,
		| "window"
		| "state"
		| "todaySharePercent"
		| "forecastTodayPercent"
		| "attemptPercent"
		| "modelSpecific"
	> &
		Partial<
			Pick<
				AllowanceWindowForecast,
				| "projectedLeftAtResetPercent"
				| "reservePercent"
				| "resetsAt"
				| "usedPercent"
			>
		>)[];
	/** A metered route's reported credit balance; without one it is not credit-backed. */
	credits?: { balanceUsd: number; dailySpendUsd: number | null };
}

export type AllowanceCandidate = {
	choice: Pick<
		ScoredChoice,
		| "key"
		| "tool"
		| "model"
		| "effort"
		| "expectedCostUsd"
		| "expectedCostPerLandedUsd"
		| "expectedDurationMs"
		| "verifiedSuccesses"
	> & { expectedSuccess: number; creditPool?: CreditPoolReading };
	allowance?: ChoiceAllowance;
	runnerLoad?: number;
	/** Allowance the forecast leaves unused; set only where this Work may spend it. */
	surplus?: {
		/** The route has too few results of its own, so the wider margin applies. */
		explore: boolean;
	};
};

/** Credit routes this close to the lowest cost per landed Work compete on measured run time. */
const COST_TIE_SHARE = 0.2;

/** A policy-ranked daily pool can compete with pay-as-you-go within eight points. */
const BUDGETED_CREDIT_SUCCESS_MARGIN = 0.08;

/** Points above the reserve that must be left at reset before allowance counts as surplus. */
const SURPLUS_POINTS = 10;

/** How far below the best estimate a barely tried surplus route may still be picked. */
export const SURPLUS_SUCCESS_MARGIN = 0.15;

const spareWindow = (window: Pick<AllowanceWindowForecast, "state">): boolean =>
	window.state === "within_pace" || window.state === "expiring";

/**
 * A subscription route's tier: 0 would expire unused, 1 under its
 * pace line, 4 ahead of pace, 6 exhausted, stale or missing. Other routes are 5.
 */
export function subscriptionTier(allowance: ChoiceAllowance | undefined) {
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
 * Whether every window that limits the route is forecast to reset with well
 * more than its reserve unused. `expiring` says the same only close to reset,
 * when too little time is left to spend a large surplus.
 */
export function forecastSurplus(allowance: ChoiceAllowance | undefined) {
	return (
		allowance?.subscription === true &&
		subscriptionTier(allowance) <= 1 &&
		allowance.windows.length > 0 &&
		allowance.windows.every(
			(window) =>
				spareWindow(window) &&
				typeof window.projectedLeftAtResetPercent === "number" &&
				window.projectedLeftAtResetPercent - (window.reservePercent ?? 0) >=
					SURPLUS_POINTS,
		)
	);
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

function fundedPool({ allowance, choice }: AllowanceCandidate) {
	const { creditPool, expectedCostUsd } = choice;
	return !allowance?.subscription &&
		creditPool?.constraint === "available" &&
		creditPool.remainingUsd !== null &&
		expectedCostUsd !== null &&
		creditPool.remainingUsd >= expectedCostUsd
		? creditPool
		: undefined;
}

/**
 * Lower tiers win among comparable routes: subscription allowance that would
 * expire, then allowance under its pace line, then credits whose reported
 * balance covers this run's expected cost (2 within their pace, 3 ahead), then
 * subscription allowance ahead of pace, then metered routes without verified
 * credit for the run. A stale, missing or exhausted reading comes last.
 */
function allowanceTier(candidate: AllowanceCandidate) {
	const { allowance, choice } = candidate;
	if (candidate.surplus) return 0;
	if (allowance?.subscription) return subscriptionTier(allowance);
	const left = creditLeft(candidate);
	const cost = choice.expectedCostUsd;
	if (left === null || cost === null || left < cost) return 5;
	return choice.creditPool
		? choice.creditPool.runwayHours === undefined
			? 2
			: 3
		: allowance?.state === "credits_ahead_of_pace"
			? 3
			: 2;
}

const TIER_REASON = [
	"its subscription allowance would otherwise expire unused at reset",
	"its subscription allowance is under its weekly pace line",
	"no comparable subscription route has allowance under its pace line, so it uses credits whose balance covers this run",
	"no comparable subscription route has allowance under its pace line, so it uses credits whose balance covers this run, though they run ahead of their pace",
	"no comparable route has allowance under its pace line or verified credits for this run, so it uses subscription allowance ahead of pace",
	"no comparable route has spendable subscription allowance or verified credits for this run",
	"no comparable route has a fresh subscription reading or verified credits for this run",
];

/**
 * How much a plan stands to lose at its reset, as points per hour left: the
 * tightest window's room above the reserve over the time to spend it. A plan
 * near its reset outranks one with a week to go. A burst counts only as the
 * allowance it used, so sending Work to a plan does not swing picks away from it.
 */
export const allowanceToLose = (
	windows: ChoiceAllowance["windows"],
	now: number,
) =>
	Math.min(
		...windows.map((window) => {
			if (!window.resetsAt || window.usedPercent === undefined)
				return window.todaySharePercent / 24;
			const hoursLeft = (Date.parse(window.resetsAt) - now) / 3_600_000;
			const room = 100 - (window.reservePercent ?? 0) - window.usedPercent;
			return Math.max(0, room) / Math.max(1, hoursLeft);
		}),
	);

/** Compare the allowance per hour and per pick if the next run goes to this plan. */
export function allowancePerPick(
	windows: ChoiceAllowance["windows"],
	picks: number,
	now: number,
) {
	if (!windows.length) return -Infinity;
	// A route's own model window does not change the rate for its shared plan.
	const shared = windows.filter((window) => !window.modelSpecific);
	return allowanceToLose(shared.length ? shared : windows, now) / (picks + 1);
}

function routesOnPlanDueForWork(
	candidates: readonly AllowanceCandidate[],
	now: number,
) {
	const plans = new Map<string, number>();
	const planOf = ({ allowance, choice }: AllowanceCandidate) =>
		allowance?.plan ?? choice.tool;
	for (const candidate of candidates) {
		const windows = candidate.allowance?.windows ?? [];
		const plan = planOf(candidate);
		const share = allowancePerPick(
			windows,
			candidate.allowance?.planPicks ?? 0,
			now,
		);
		plans.set(plan, Math.max(plans.get(plan) ?? -Infinity, share));
	}
	if (plans.size < 2) return candidates;
	const most = Math.max(...plans.values());
	return candidates.filter(
		(candidate) => plans.get(planOf(candidate)) === most,
	);
}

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

const durationPerLanded = ({ choice, runnerLoad }: AllowanceCandidate) =>
	typeof choice.expectedDurationMs === "number"
		? (choice.expectedDurationMs / choice.expectedSuccess) *
			(1 + Math.min(1, (runnerLoad ?? 0) / 20))
		: Number.POSITIVE_INFINITY;

export function allowanceReceipt(allowance: ChoiceAllowance | undefined) {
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
 * Among routes within the success margin of the best, honor a spendable
 * provider pool offered before the first subscription with spare allowance.
 * Otherwise share picks among the open plans by their allowance per hour left,
 * or the lowest allowance tier when none is open. Subscription routes then prefer
 * a model's own window when the Work fits it and the most slack in today's
 * share; credit routes prefer
 * the lowest cost per landed Work, and the fastest measured run among those
 * within `COST_TIE_SHARE` of it.
 *
 * A surplus route goes before provider pools, and one with few results of its
 * own may sit `SURPLUS_SUCCESS_MARGIN` below the best. Among surplus routes the
 * best estimate wins, not the one that spends least.
 */
export function allowancePick(
	candidates: readonly AllowanceCandidate[],
	hard: boolean,
	preferred?: RoutingRouteRef | null,
	preferBudgetedCredits = false,
	now = Date.now(),
) {
	const matchesDefault = ({ choice }: AllowanceCandidate) =>
		preferred ? Number(routeRefMatches(preferred, choice)) : 0;
	const breakTie = (left: AllowanceCandidate, right: AllowanceCandidate) =>
		matchesDefault(right) - matchesDefault(left) ||
		(left.runnerLoad ?? Infinity) - (right.runnerLoad ?? Infinity);
	const best = Math.max(
		...candidates.map(({ choice }) => choice.expectedSuccess),
	);
	const floor = best - ADAPTIVE_SUCCESS_MARGIN;
	const spare = ({ allowance }: AllowanceCandidate) =>
		subscriptionTier(allowance) <= 1;
	const bestIndex = candidates.findIndex(
		(candidate) => candidate.choice.expectedSuccess === best,
	);
	const widerCreditComparison =
		preferBudgetedCredits &&
		!hard &&
		bestIndex > 0 &&
		allowanceTier(candidates[bestIndex]!) === 5 &&
		!candidates.some(
			(candidate) =>
				spare(candidate) && candidate.choice.expectedSuccess >= floor,
		);
	const successFloor = (candidate: AllowanceCandidate, index: number) =>
		candidate.surplus?.explore
			? best - SURPLUS_SUCCESS_MARGIN
			: widerCreditComparison &&
				  index < bestIndex &&
				  fundedPool(candidate)?.budget?.period === "day"
				? best - BUDGETED_CREDIT_SUCCESS_MARGIN
				: floor;
	const comparable = candidates.filter(
		(candidate, index) =>
			candidate.choice.expectedSuccess >= successFloor(candidate, index),
	);
	const firstSpare = comparable.findIndex(spare);
	const surplus = comparable.some((candidate) => candidate.surplus);
	const policyCredit =
		firstSpare > 0 && !surplus
			? comparable.slice(0, firstSpare).find(fundedPool)
			: undefined;
	const open = comparable.filter((candidate) => allowanceTier(candidate) <= 1);
	const plan = routesOnPlanDueForWork(open, now);
	const field = policyCredit ? [policyCredit] : plan.length ? plan : comparable;
	const tier = Math.min(...field.map(allowanceTier));
	const pool = field.filter((candidate) => allowanceTier(candidate) === tier);
	const cheapest = Math.min(...pool.map(costPerLanded));
	const pick =
		tier <= 1
			? [...pool].sort(
					(left, right) =>
						(pool.some((candidate) => candidate.surplus)
							? right.choice.expectedSuccess - left.choice.expectedSuccess
							: 0) ||
						dedicatedFit(right.allowance, hard) -
							dedicatedFit(left.allowance, hard) ||
						todaySlack(right.allowance) - todaySlack(left.allowance) ||
						right.choice.expectedSuccess - left.choice.expectedSuccess ||
						breakTie(left, right),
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
							right.choice.expectedSuccess - left.choice.expectedSuccess ||
							breakTie(left, right),
					)[0]!;
	const fit =
		tier <= 1 && dedicatedFit(pick.allowance, hard) > 0
			? hard
				? "; its model's own window has headroom for this hard Work"
				: "; its model's own window would otherwise expire"
			: "";
	const reset =
		!policyCredit && plan.length < open.length
			? "; it is due for the next pick based on allowance per hour until reset and recent picks"
			: "";
	const duration = pick.choice.expectedDurationMs;
	const speed =
		tier >= 2 && typeof duration === "number"
			? costPerLanded(pick) > cheapest
				? ` Measured runs take about ${minutes(duration)}, with a shorter estimated time per landing than a cheaper comparable route.`
				: ` Measured runs take about ${minutes(duration)}.`
			: "";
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
	// An explicitly higher-ranked pool is an intentional use of credits.
	const skipped =
		onSubscription || policyCredit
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
		.flatMap((candidate, index) => {
			if (candidate === pick) return [];
			const minimum = successFloor(candidate, index);
			return [
				candidate.choice.expectedSuccess < minimum
					? `${routeLabel(candidate.choice)}: ${percent(candidate.choice.expectedSuccess)} expected success, below ${percent(minimum)}`
					: `${routeLabel(candidate.choice)}: ${describeAllowance(candidate, hard)}`,
			];
		})
		.slice(0, 4);
	const price = pick.choice.expectedCostUsd;
	const creditPool = pick.choice.creditPool;
	const detail =
		creditPool && (tier === 2 || tier === 3)
			? ` (${creditPool.name}: $${creditPool.remainingUsd?.toFixed(2)} left${creditPool.runwayHours === undefined ? "" : `, about ${creditPool.runwayHours.toFixed(1)} hours at the recorded spend rate`})`
			: pick.allowance?.summary
				? ` (${pick.allowance.summary.slice(0, 200)})`
				: "";
	const load =
		pick.runnerLoad === undefined
			? ""
			: ` This runner reports ${pick.runnerLoad} running or waiting.`;
	const verified = pick.choice.verifiedSuccesses;
	const reason = policyCredit
		? "runner policy lists this funded credit pool before comparable subscription allowance with headroom"
		: pick.surplus
			? `its subscription is forecast to reset with allowance unused${pick.choice.expectedSuccess < floor ? ", and it has too few results of its own to rule out" : ""}`
			: pick.choice.expectedSuccess < floor
				? "runner policy lists this funded daily credit pool before a pay-as-you-go route with a similar success estimate"
				: TIER_REASON[tier];
	return {
		chosen: pick.choice.key,
		summary:
			`Allowance pacing chose ${routeLabel(pick.choice)}: ${reason}${reset}${fit}${detail}.` +
			` ${percent(pick.choice.expectedSuccess)} expected success${verified ? `, with ${verified} verified ${verified === 1 ? "success" : "successes"} on this route` : ""}.` +
			(price === null ? "" : ` About $${price.toPrecision(3)} per run.`) +
			(pick.choice.expectedCostPerLandedUsd == null
				? ""
				: ` Estimated $${pick.choice.expectedCostPerLandedUsd.toPrecision(3)} per landing including retries.`) +
			speed +
			(matchesDefault(pick)
				? " Matches this Work's configured default route."
				: "") +
			load +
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
