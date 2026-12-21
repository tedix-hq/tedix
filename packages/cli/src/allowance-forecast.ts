import type {
	AllowanceWindowForecast,
	PlanAllowanceForecast,
	RouteAllowance,
	SubscriptionAllowanceState,
} from "@tedix/api-contract/schemas/allowance-forecast";
import type { RoutingPolicy } from "@tedix/api-contract/schemas/runner-routing";
import { describeWindow, forecastWindows } from "./allowance-window-forecast";
import type { AttemptQuotaSample, BudgetSnapshot } from "./scheduler-budget";
import type { PacePolicy } from "./scheduler-pacing";
import type { startupCreditPace } from "./scheduler-startup-credits";

/** A weekly window moves slowly; an older reading is stale and never counts as spare. */
const FORECAST_MAX_AGE_MS = 30 * 60_000;

type ForecastPolicy = PacePolicy & Pick<RoutingPolicy, "signalMaxAgeMs">;

const severity: Record<SubscriptionAllowanceState, number> = {
	missing: 0,
	stale: 0,
	exhausted: 1,
	ahead_of_pace: 2,
	within_pace: 3,
	expiring: 4,
};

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
