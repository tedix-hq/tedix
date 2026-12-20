import type {
	AllowanceWindowForecast,
	PlanAllowanceForecast,
	RouteAllowance,
	SubscriptionAllowanceState,
} from "@tedix/api-contract/schemas/allowance-forecast";
import type { RoutingPolicy } from "@tedix/api-contract/schemas/runner-routing";
import { agentTraits } from "./agent-traits";
import type { AttemptQuotaSample, BudgetSnapshot } from "./scheduler-budget";
import {
	nearLimitFor,
	type PacePolicy,
	paceReserve,
	weeklyWindows,
} from "./scheduler-pacing";
import type { startupCreditPace } from "./scheduler-startup-credits";

const HOUR_MS = 3_600_000;
const WEEK_HOURS = 168;
/** Spare allowance this close to reset counts as expiring when at least this many points would be left. */
const EXPIRING_SPARE_POINTS = 5;
/** A weekly window moves slowly; an older reading is stale and never counts as spare. */
const FORECAST_MAX_AGE_MS = 30 * 60_000;

type ForecastPolicy = PacePolicy & Pick<RoutingPolicy, "signalMaxAgeMs">;

/**
 * A window named "Weekly · Fable" limits only models named in its suffix;
 * a plain "Weekly" window limits every model on the plan. Without a model
 * (a tool's own default) every window applies.
 */
export function windowAppliesToModel(name: string, model: string | undefined) {
	const scope = name.split(" · ").slice(1).join(" · ").trim();
	if (!scope || !model) return true;
	const id = model.toLowerCase();
	return scope
		.split(",")
		.map((part) => part.trim().toLowerCase().replace(/\s+/g, "-"))
		.some((token) => token.length > 0 && id.includes(token));
}

const severity: Record<SubscriptionAllowanceState, number> = {
	missing: 0,
	stale: 0,
	exhausted: 1,
	ahead_of_pace: 2,
	within_pace: 3,
	expiring: 4,
};

const round = (value: number) => Math.round(value * 10) / 10;

/**
 * Forecast every weekly window in a reading to its reset. The remaining
 * usable allowance (above the reserve, which tapers to the near-limit floor
 * toward reset) is spread over the remaining days, so a quiet day leaves a
 * larger share for the next. Burn comes from the plan's own readings, which
 * include interactive use, not only runner Attempts. A window admits another
 * run only while that burn plus the measured use of one Attempt fits today's
 * share.
 */
export function forecastWindows(
	policy: ForecastPolicy,
	id: string,
	budget: BudgetSnapshot,
	now: number,
	executor = id,
	model?: string,
	attemptSamples: readonly AttemptQuotaSample[] = [],
): AllowanceWindowForecast[] {
	const { reserve, minimumReserve } = paceReserve(policy, id, budget, now);
	if (
		policy.paceReservePercent?.[id] === 0 &&
		!agentTraits(id).planLimits?.requiresWeeklyForecast
	)
		return [];
	const floor = Math.max(nearLimitFor(policy, id, executor), minimumReserve);
	const taperHours = policy.paceTaperHours ?? 30;
	const previous = budget.previousUsage;
	const elapsed = previous
		? (budget.observedAt - previous.observedAt) / HOUR_MS
		: 0;
	const prior =
		previous && previous.plan === budget.plan && elapsed >= 1 && elapsed <= 24
			? (previous.windows ?? [])
			: [];
	return weeklyWindows(budget, now)
		.filter((reading) => windowAppliesToModel(reading.name, model))
		.slice(0, 8)
		.map((reading) => {
			const hoursLeft = (reading.resetAt - now) / HOUR_MS;
			const reserveNow =
				reserve > floor && taperHours > 0
					? floor + (reserve - floor) * Math.min(1, hoursLeft / taperHours)
					: Math.max(reserve, floor);
			const used = reading.usedPercent;
			const usable = Math.max(0, 100 - reserveNow - used);
			const share = usable * Math.min(1, 24 / hoursLeft);
			// Providers report the same reset a few hundred milliseconds apart.
			const before = prior.find(
				(window) =>
					window.name === reading.name &&
					window.resetAt !== undefined &&
					Math.abs(window.resetAt - reading.resetAt) < HOUR_MS &&
					typeof window.usedPercent === "number",
			);
			const delta =
				before?.usedPercent !== undefined ? used - before.usedPercent : -1;
			const windowHours =
				(reading.durationMinutes ?? WEEK_HOURS * 60) / 60 -
				(reading.resetAt - budget.observedAt) / HOUR_MS;
			// Recent burn reacts to a spike; the window's average keeps one
			// quiet night from looking like a quiet week.
			const recent = delta >= 0 ? delta / elapsed : null;
			const average = windowHours >= 6 ? used / windowHours : null;
			const [rate, basis] =
				recent !== null && average !== null
					? ([(recent + average) / 2, "blended"] as const)
					: recent !== null
						? ([recent, "recent"] as const)
						: average !== null
							? ([average, "window_average"] as const)
							: ([null, null] as const);
			const samples = attemptSamples.filter(
				(sample) =>
					(!sample.window || sample.window === reading.name) &&
					(!sample.resetAt ||
						Math.abs(sample.resetAt - reading.resetAt) < HOUR_MS),
			);
			const attemptPercent = samples.length
				? samples.reduce((sum, sample) => sum + sample.percent, 0) /
					samples.length
				: null;
			const forecastToday =
				rate === null ? null : rate * Math.min(24, hoursLeft);
			const runFits =
				attemptPercent === null ||
				(forecastToday ?? 0) + attemptPercent <= share;
			const projectedUse = rate === null ? null : rate * hoursLeft;
			const projectedLeft =
				projectedUse === null
					? null
					: Math.max(0, Math.min(100, 100 - used - projectedUse));
			const daysShort =
				rate === null
					? null
					: rate > 0 && projectedUse! > usable
						? (hoursLeft - usable / rate) / 24
						: 0;
			const linearAllowed =
				(100 - reserveNow) *
					Math.max(
						0,
						1 - hoursLeft / ((reading.durationMinutes ?? WEEK_HOURS * 60) / 60),
					) +
				(policy.paceLeadPercent ?? 10);
			const state: SubscriptionAllowanceState =
				usable <= 0
					? "exhausted"
					: !runFits
						? "ahead_of_pace"
						: daysShort !== null
							? daysShort > 0
								? "ahead_of_pace"
								: hoursLeft <= taperHours &&
									  projectedLeft! - floor >= EXPIRING_SPARE_POINTS
									? "expiring"
									: "within_pace"
							: used > linearAllowed
								? "ahead_of_pace"
								: "within_pace";
			return {
				window: reading.name,
				state,
				usedPercent: round(used),
				resetsAt: new Date(reading.resetAt).toISOString(),
				reservePercent: round(reserveNow),
				todaySharePercent: round(share),
				forecastTodayPercent:
					forecastToday === null ? null : round(forecastToday),
				attemptPercent: attemptPercent === null ? null : round(attemptPercent),
				burnPercentPerHour: rate === null ? null : Math.round(rate * 100) / 100,
				burnBasis: basis,
				projectedLeftAtResetPercent:
					projectedLeft === null ? null : round(projectedLeft),
				daysShort: daysShort === null ? null : round(daysShort),
				modelSpecific: reading.name.includes(" · "),
			};
		});
}

function describeWindow(window: AllowanceWindowForecast) {
	const state = window.state.replaceAll("_", " ");
	const burn =
		window.forecastTodayPercent === null
			? "no burn rate yet"
			: `forecast ${window.forecastTodayPercent} today`;
	const left =
		window.projectedLeftAtResetPercent === null
			? ""
			: `, ${window.projectedLeftAtResetPercent}% left at reset`;
	const run =
		typeof window.attemptPercent === "number"
			? `, ${window.attemptPercent} per run`
			: "";
	const short = window.daysShort ? `, ${window.daysShort} days short` : "";
	return `${window.window} ${state}: ${window.usedPercent}% used, ${window.todaySharePercent} points for today, ${burn}${run}${left}${short}`;
}

/** The plan's state: its most limiting window decides; stale or missing readings never count as spare. */
export function planForecast(
	policy: ForecastPolicy,
	id: string,
	budget: BudgetSnapshot | undefined,
	now: number,
	executor = id,
	model?: string,
	attemptSamples?: readonly AttemptQuotaSample[],
): PlanAllowanceForecast {
	if (!budget || budget.source !== "native")
		return {
			observedAt: budget ? new Date(budget.observedAt).toISOString() : null,
			state: budget ? "stale" : "missing",
			windows: [],
		};
	const windows = forecastWindows(
		policy,
		id,
		budget,
		now,
		executor,
		model,
		attemptSamples,
	);
	const fresh =
		now >= budget.observedAt &&
		now - budget.observedAt <=
			Math.max(policy.signalMaxAgeMs, FORECAST_MAX_AGE_MS);
	const state: SubscriptionAllowanceState = !windows.length
		? "missing"
		: !fresh
			? "stale"
			: windows.reduce<SubscriptionAllowanceState>(
					(worst, window) =>
						severity[window.state] < severity[worst] ? window.state : worst,
					"expiring",
				);
	return {
		observedAt: new Date(budget.observedAt).toISOString(),
		state,
		windows,
	};
}

const slack = (window: AllowanceWindowForecast) =>
	window.todaySharePercent -
	(window.forecastTodayPercent ?? 0) -
	(window.attemptPercent ?? 0);

/** What a route's subscription reading or startup credits allow, for the route picker. */
export function routeAllowance(
	policy: ForecastPolicy,
	id: string,
	reading: BudgetSnapshot | undefined,
	now: number,
	executor: string,
	model: string | undefined,
	creditPace: ReturnType<typeof startupCreditPace> | undefined,
	credit: NonNullable<RoutingPolicy["startupCredits"]>[string] | undefined,
	attemptSamples?: readonly AttemptQuotaSample[],
): RouteAllowance | undefined {
	if (creditPace && credit) {
		const ahead = creditPace.ahead === true;
		return {
			state: ahead ? "credits_ahead_of_pace" : "credits_available",
			observedAt: null,
			windows: [],
			credits: {
				balanceUsd: credit.balanceUsd,
				targetDailyUsd: Math.round(creditPace.targetDailyUsd * 100) / 100,
				dailySpendUsd:
					creditPace.dailySpendUsd === undefined
						? null
						: Math.round(creditPace.dailySpendUsd * 100) / 100,
				expiresAt: new Date(creditPace.expiresAt).toISOString(),
			},
			summary: `Credits $${Math.round(credit.balanceUsd)} left, ${ahead ? "ahead of" : "within"} their daily pace of $${creditPace.targetDailyUsd.toFixed(2)}`,
		};
	}
	if (!reading?.windows?.length) return undefined;
	const plan = planForecast(
		policy,
		id,
		reading,
		now,
		executor,
		model,
		attemptSamples,
	);
	if (plan.state === "missing") return undefined;
	const binding = plan.windows.reduce<AllowanceWindowForecast | undefined>(
		(worst, window) =>
			!worst ||
			severity[window.state] < severity[worst.state] ||
			(severity[window.state] === severity[worst.state] &&
				slack(window) < slack(worst))
				? window
				: worst,
		undefined,
	);
	const age = plan.observedAt
		? Math.round((now - Date.parse(plan.observedAt)) / 60_000)
		: null;
	const summary =
		plan.state === "stale"
			? `Reading is ${age} minutes old, so it does not count as spare allowance`
			: !binding
				? "No allowance reading, so it does not count as spare allowance"
				: [binding, ...plan.windows.filter((window) => window !== binding)]
						.map(describeWindow)
						.join("; ");
	return {
		state: plan.state,
		observedAt: plan.observedAt,
		windows: plan.windows,
		summary: summary.slice(0, 300),
	};
}
