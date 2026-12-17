import * as z from "zod";

/**
 * How a subscription window stands against its forecast pace.
 *
 * - `expiring`: near reset, the forecast leaves allowance that would expire unused.
 * - `within_pace`: forecast use fits the remaining allowance spread over the remaining days.
 * - `ahead_of_pace`: forecast use runs out before reset; extra Work belongs on credits.
 * - `exhausted`: nothing usable is left above the reserve.
 * - `stale`: the reading is too old to count as spare allowance.
 * - `missing`: no reading, so nothing counts as spare allowance.
 */
export const SUBSCRIPTION_ALLOWANCE_STATES = [
	"expiring",
	"within_pace",
	"ahead_of_pace",
	"exhausted",
	"stale",
	"missing",
] as const;

export const ROUTE_ALLOWANCE_STATES = [
	...SUBSCRIPTION_ALLOWANCE_STATES,
	"credits_available",
	"credits_ahead_of_pace",
] as const;

export type SubscriptionAllowanceState =
	(typeof SUBSCRIPTION_ALLOWANCE_STATES)[number];
export type RouteAllowanceState = (typeof ROUTE_ALLOWANCE_STATES)[number];

/** One allowance window's forecast to its reset, in points of the window (0-100). */
export const AllowanceWindowForecastSchema = z.strictObject({
	window: z.string().min(1).max(150),
	state: z.enum(SUBSCRIPTION_ALLOWANCE_STATES),
	usedPercent: z.number().min(0).max(100),
	resetsAt: z.iso.datetime(),
	reservePercent: z.number().min(0).max(100),
	/** Points that can be spent over the next 24 hours without running short later. */
	todaySharePercent: z.number().min(0).max(100),
	/** Forecast use over the next 24 hours; null without a burn rate. */
	forecastTodayPercent: z.number().nonnegative().nullable(),
	/** Measured mean use of one runner Attempt; null without samples. Older runners omit it. */
	attemptPercent: z.number().nonnegative().nullable().optional(),
	burnPercentPerHour: z.number().nonnegative().nullable(),
	/** Recent readings, the window's average since it started, or both averaged. */
	burnBasis: z.enum(["recent", "window_average", "blended"]).nullable(),
	projectedLeftAtResetPercent: z.number().min(0).max(100).nullable(),
	/** Days before reset the forecast runs out; 0 when it lasts, null without a burn rate. */
	daysShort: z.number().nonnegative().nullable(),
	/** True for a window that limits only some models, such as "Weekly · Fable". */
	modelSpecific: z.boolean(),
});
export type AllowanceWindowForecast = z.infer<
	typeof AllowanceWindowForecastSchema
>;

/** What a route's subscription windows or credits allow now. */
export const RouteAllowanceSchema = z.strictObject({
	state: z.enum(ROUTE_ALLOWANCE_STATES),
	observedAt: z.iso.datetime().nullable(),
	/** Every window that limits this route's model; the most limiting decides. */
	windows: z.array(AllowanceWindowForecastSchema).max(8),
	credits: z
		.strictObject({
			balanceUsd: z.number().nonnegative(),
			targetDailyUsd: z.number().nonnegative(),
			dailySpendUsd: z.number().nonnegative().nullable(),
			expiresAt: z.iso.datetime(),
		})
		.optional(),
	summary: z.string().min(1).max(300),
});
export type RouteAllowance = z.infer<typeof RouteAllowanceSchema>;

/** A plan's forecast for briefings, with the reading's age and missing data. */
export const PlanAllowanceForecastSchema = z.strictObject({
	observedAt: z.iso.datetime().nullable(),
	state: z.enum(SUBSCRIPTION_ALLOWANCE_STATES),
	windows: z.array(AllowanceWindowForecastSchema).max(8),
});
export type PlanAllowanceForecast = z.infer<typeof PlanAllowanceForecastSchema>;

/**
 * Metered routes picked while a subscription route had spendable allowance,
 * over the trailing day, keyed by the spare subscription window. `picks` and
 * `estimatedCostUsd` count picks where a comparable route had the headroom;
 * the `belowMargin` fields count picks where only routes below the success
 * margin had it. Older runners omit the `belowMargin` fields.
 */
export const CreditUseWithHeadroomSchema = z.strictObject({
	since: z.iso.datetime(),
	picks: z.number().int().nonnegative(),
	estimatedCostUsd: z.number().nonnegative(),
	belowMarginPicks: z.number().int().nonnegative().optional(),
	belowMarginCostUsd: z.number().nonnegative().optional(),
	byWindow: z
		.record(
			z.string().min(1).max(200),
			z.strictObject({
				picks: z.number().int().nonnegative(),
				estimatedCostUsd: z.number().nonnegative(),
				belowMarginPicks: z.number().int().nonnegative().optional(),
				belowMarginCostUsd: z.number().nonnegative().optional(),
			}),
		)
		.refine((rows) => Object.keys(rows).length <= 16, "At most 16 windows"),
});
export type CreditUseWithHeadroom = z.infer<typeof CreditUseWithHeadroomSchema>;
