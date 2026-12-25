import type { RoutingPolicy } from "@tedix/api-contract/schemas/runner-routing";
import {
	defaultPaceReservePercent,
	defaultRoutingPolicy,
} from "./lane-routing-defaults";
import type {
	BudgetSnapshot,
	UsageWindow,
	WeeklySubscriptionUse,
} from "./scheduler-budget";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;
export const DEFAULT_TAPER_HOURS = 30;

const subscriptionUseMaxAgeMs = 45 * 60_000;

export function routingPolicyForOwner(
	policy: RoutingPolicy,
	ownerId: string | null,
) {
	const owners = policy.paceReservePercentByOwner;
	if (!ownerId || !owners || !Object.hasOwn(owners, ownerId)) return policy;
	const reserves = { ...policy.paceReservePercent };
	for (const [provider, reserve] of Object.entries(owners[ownerId]!)) {
		const baseline =
			reserves[provider] ?? defaultPaceReservePercent[provider] ?? 0;
		if (reserve > 0) reserves[provider] = Math.max(reserve, baseline);
	}
	return { ...policy, paceReservePercent: reserves };
}

export interface WeeklyPace {
	subscriptionUse?: WeeklySubscriptionUse;
	/** Window the pace was read from, e.g. "Weekly" or "Weekly Opus". */
	window: string;
	usedPercent: number;
	/** Most of the allowance the pace allows to be used by now. */
	allowedPercent: number;
	reservePercent: number;
	resetAt: number;
	/** Use is over the pace line, so new Work waits. */
	ahead: boolean;
	/** When the line rises to today's use, if it is over the line now. */
	opensAt?: number;
	burnPercentPerHour?: number;
	hoursToFloor?: number;
	/** Recent burn would reach the floor before reset. Reported, never a refusal. */
	forecastAhead: boolean;
	floorReached: boolean;
}

export type PacePolicy = Partial<
	Pick<
		RoutingPolicy,
		| "paceReservePercent"
		| "paceLeadPercent"
		| "paceTaperHours"
		| "nearLimitPercent"
		| "nearLimitPercentByExecutor"
	>
>;

export function nearLimitFor(policy: PacePolicy, id: string, executor = id) {
	return (
		policy.nearLimitPercentByExecutor?.[id] ??
		policy.nearLimitPercentByExecutor?.[executor] ??
		policy.nearLimitPercent ??
		defaultRoutingPolicy.nearLimitPercent
	);
}

/** The reserve in points: whole until the taper starts, then down to the near-limit floor at reset. */
export function reserveNow(
	policy: PacePolicy,
	reserve: number,
	floor: number,
	hoursLeft: number,
) {
	const taperHours = policy.paceTaperHours ?? DEFAULT_TAPER_HOURS;
	return reserve > floor && taperHours > 0
		? floor + (reserve - floor) * Math.min(1, hoursLeft / taperHours)
		: Math.max(reserve, floor);
}

/** The pace line: the most of a weekly window that may be used by now. */
export function paceLine(
	policy: PacePolicy,
	reservePercent: number,
	hoursLeft: number,
) {
	const usable = 100 - reservePercent;
	const elapsed = Math.max(0, 1 - hoursLeft / (WEEK_MS / HOUR_MS));
	return Math.min(usable, usable * elapsed + (policy.paceLeadPercent ?? 10));
}

export function weeklyPace(
	policy: PacePolicy,
	id: string,
	budget: BudgetSnapshot | undefined,
	now = Date.now(),
	executor = id,
): WeeklyPace | undefined {
	const { reserve, windows, subscriptionUse } = pacedWindows(
		policy,
		id,
		budget,
		now,
	);
	if (!budget || !windows.length) return undefined;
	const previous = budget.previousUsage;
	const elapsedHours = previous
		? (budget.observedAt - previous.observedAt) / HOUR_MS
		: 0;
	const comparable =
		previous?.plan === budget.plan &&
		previous &&
		elapsedHours >= 1 &&
		elapsedHours <= 24 &&
		now >= budget.observedAt &&
		now - budget.observedAt <= DAY_MS
			? weeklyWindows(previous, now)
			: [];
	const floor = nearLimitFor(policy, id, executor);
	let worst: WeeklyPace | undefined;
	let worstPressure = -Infinity;
	for (const reading of windows) {
		const used = reading.usedPercent;
		const hoursLeft = (reading.resetAt - now) / HOUR_MS;
		const reservePercent = reserveNow(policy, reserve, floor, hoursLeft);
		const allowed = paceLine(policy, reservePercent, hoursLeft);
		const prior = comparable.find(
			(window) =>
				window.name === reading.name && window.resetAt === reading.resetAt,
		);
		const delta = prior ? used - prior.usedPercent : -1;
		const rate = delta >= 0 ? delta / elapsedHours : undefined;
		const hoursToFloor =
			rate && rate > 0
				? Math.max(
						0,
						(100 - floor - used) / rate - (now - budget.observedAt) / HOUR_MS,
					)
				: undefined;
		const floorReached = 100 - used <= floor;
		const pressure = floorReached ? Infinity : used - allowed;
		if (worst && pressure <= worstPressure) continue;
		worstPressure = pressure;
		const ahead = used > allowed;
		worst = {
			window: reading.name,
			subscriptionUse,
			resetAt: reading.resetAt,
			usedPercent: Math.round(used * 10) / 10,
			allowedPercent: Math.round(allowed * 10) / 10,
			reservePercent: Math.round(reservePercent * 10) / 10,
			ahead,
			...(ahead && {
				opensAt: lineReaches(policy, reserve, floor, reading, now),
			}),
			burnPercentPerHour: rate,
			hoursToFloor,
			forecastAhead: hoursToFloor !== undefined && hoursToFloor < hoursLeft,
			floorReached,
		};
	}
	return worst;
}

/** When the rising line meets the window's current use, to a quarter hour; the reset at the latest. */
function lineReaches(
	policy: PacePolicy,
	reserve: number,
	floor: number,
	reading: ResetWindow,
	now: number,
) {
	for (let at = now; at < reading.resetAt; at += HOUR_MS / 4) {
		const hoursLeft = (reading.resetAt - at) / HOUR_MS;
		const reservePercent = reserveNow(policy, reserve, floor, hoursLeft);
		if (reading.usedPercent <= paceLine(policy, reservePercent, hoursLeft))
			return at;
	}
	return reading.resetAt;
}

type MeasuredWindow = UsageWindow & { usedPercent: number };
type ResetWindow = MeasuredWindow & { resetAt: number };

const shortWindow = /\b(?:hours?|minutes?|daily|sessions?|\d+h|1[- ]?day)\b/i;
const weeklyWindow = /\b(?:week(?:ly)?|7[- ]?days?|seven[- ]days?)\b/i;

function windowCadence(window: UsageWindow) {
	const name = window.name.replaceAll("_", " ");
	if (/\b(?:extra|overage|credits?)\b/i.test(name)) return "other";
	if (window.durationMinutes !== undefined) {
		if (window.durationMinutes === WEEK_MS / 60_000) return "weekly";
		return window.durationMinutes <= FIVE_HOURS_MS / 60_000 ? "short" : "other";
	}
	if (/\b(?:months?|monthly)\b/i.test(name)) return "other";
	if (weeklyWindow.test(name)) return "weekly";
	if (shortWindow.test(name)) return "short";
	return "unknown";
}

export function weeklyWindows(
	budget: BudgetSnapshot,
	now: number,
): ResetWindow[] {
	// Old receipts may have only a percentage and a reset. Treat them as
	// unnamed readings, but never infer a cadence from a status warning.
	const reported = budget.windows ?? [];
	const legacy =
		!reported.length &&
		budget.source === "native" &&
		budget.remainingFromWindows === undefined &&
		budget.remainingPercent !== undefined
			? {
					name: "",
					usedPercent: 100 - budget.remainingPercent,
					resetAt: budget.resetAt,
				}
			: undefined;
	const windows = (legacy ? [legacy] : reported).filter(
		(window): window is ResetWindow =>
			typeof window.resetAt === "number" &&
			window.resetAt > budget.observedAt &&
			window.resetAt <= now + WEEK_MS &&
			typeof window.usedPercent === "number" &&
			Number.isFinite(window.usedPercent),
	);
	const named = windows.filter(
		(window) => window.resetAt > now && windowCadence(window) === "weekly",
	);
	if (named.length) return named;
	const unknown = windows.filter(
		(window) =>
			windowCadence(window) === "unknown" &&
			window.resetAt - budget.observedAt <= WEEK_MS,
	);
	// Use the receipt's observation time, not today's time-to-reset, to
	// distinguish a weekly reading from a five-hour reading. When both
	// fit, only infer the regular long window from a labeled shorter peer.
	const latest = Math.max(...unknown.map(({ resetAt }) => resetAt));
	const inferred = unknown.filter(
		(window) =>
			window.resetAt - budget.observedAt > FIVE_HOURS_MS ||
			(window.resetAt === latest &&
				windows.some(
					(other) =>
						windowCadence(other) === "short" && other.resetAt < window.resetAt,
				)),
	);
	return inferred
		.filter((window) => window.resetAt > now)
		.map((window) =>
			window === legacy ? { ...window, name: "Weekly" } : window,
		);
}

export function freshWeeklySubscriptionUse(
	budget: BudgetSnapshot | undefined,
	now: number,
) {
	const estimate = budget?.subscriptionUse;
	return estimate &&
		estimate.asOf <= now &&
		now - estimate.asOf <= subscriptionUseMaxAgeMs
		? estimate
		: undefined;
}

/** The weekly reserve kept for interactive use, before it tapers toward reset. */
export function paceReserve(
	policy: PacePolicy,
	id: string,
	budget: BudgetSnapshot | undefined,
	now: number,
) {
	const configured = policy.paceReservePercent?.[id];
	const baseline = configured ?? defaultPaceReservePercent[id] ?? 0;
	const subscriptionUse = freshWeeklySubscriptionUse(budget, now);
	const reserve =
		baseline > 0 && subscriptionUse
			? Math.max(
					configured ?? 0,
					Math.min(15, Math.max(10, subscriptionUse.interactivePercent)),
				)
			: baseline;
	return { reserve, subscriptionUse };
}

function pacedWindows(
	policy: PacePolicy,
	id: string,
	budget: BudgetSnapshot | undefined,
	now: number,
) {
	const { reserve, subscriptionUse } = paceReserve(policy, id, budget, now);
	return {
		reserve,
		subscriptionUse,
		windows: budget && reserve > 0 ? weeklyWindows(budget, now) : [],
	};
}

/** Weekly pace and the independent allowance still subject to the flat limit. */
export function allowanceForRouting(
	policy: PacePolicy & Pick<RoutingPolicy, "signalMaxAgeMs">,
	id: string,
	budget: BudgetSnapshot | undefined,
	now: number,
	headroom?: number,
	executor = id,
) {
	if (!budget) return { nearLimitLeft: headroom };
	const fresh = now - budget.observedAt <= policy.signalMaxAgeMs;
	const measured = (budget.windows ?? []).filter(
		(window): window is MeasuredWindow =>
			typeof window.usedPercent === "number" &&
			Number.isFinite(window.usedPercent),
	);
	const active = measured.filter((window) =>
		Number.isFinite(window.resetAt) ? window.resetAt! > now : fresh,
	);
	const { windows: weekly } = pacedWindows(policy, id, budget, now);
	const pace = weeklyPace(policy, id, budget, now, executor);
	const paced = new Set<UsageWindow>(weekly);
	const activeLeft = Math.min(
		...active.map((window) => 100 - window.usedPercent),
	);
	// A native aggregate can be a legacy window total or a separate status.
	// Only compare the old total to the original windows to identify its
	// source; never include expired windows in today's allowance.
	const fromWindows =
		budget.remainingFromWindows ??
		(measured.length > 0 &&
			budget.remainingPercent ===
				Math.min(...measured.map((window) => 100 - window.usedPercent)));
	const remainingReset =
		budget.remainingResetAt === null
			? undefined
			: (budget.remainingResetAt ?? budget.resetAt);
	const summary =
		fresh &&
		(remainingReset === undefined || remainingReset > now) &&
		!fromWindows &&
		(measured.length > 0 || weekly.length === 0)
			? budget.remainingPercent
			: undefined;
	const nearLimitLeft = Math.min(
		...active
			.filter((window) => !paced.has(window))
			.map((window) => 100 - window.usedPercent),
		summary ?? Infinity,
		// T3 headroom below all active windows can reflect a hard cap.
		headroom !== undefined && headroom < activeLeft ? headroom : Infinity,
	);
	return {
		pace,
		nearLimitLeft: nearLimitLeft === Infinity ? undefined : nearLimitLeft,
	};
}

/** "Weekly 62% used, pace allows 41% by now, 45% reserve, resets …". */
export function describePace(pace: WeeklyPace): string {
	const burn =
		pace.burnPercentPerHour === undefined
			? ""
			: `, burn ${pace.burnPercentPerHour.toFixed(2)} points/hour`;
	const forecast =
		pace.hoursToFloor === undefined
			? ""
			: `, floor in ${pace.hoursToFloor.toFixed(1)} hours`;
	const split = pace.subscriptionUse
		? `, past 7 days estimated: ${pace.subscriptionUse.interactivePercent}% interactive, ${pace.subscriptionUse.runnerPercent}% runner`
		: "";
	return `${pace.window} ${pace.usedPercent}% used, pace allows ${pace.allowedPercent}% by now, ${pace.reservePercent}% reserve, resets ${new Date(pace.resetAt).toISOString()}${burn}${forecast}${split}`;
}

/** Why a plan takes no new Work now, in plain words; undefined while it is open. */
export function paceHold(pace: WeeklyPace | undefined) {
	if (!pace || (!pace.ahead && !pace.floorReached)) return undefined;
	const until = (at: number) => `${new Date(at).toISOString().slice(0, 16)}Z`;
	return pace.floorReached
		? `at its weekly allowance floor, so Work waits for the reset at ${until(pace.resetAt)}`
		: `over its weekly pace line, so Work waits for the line to rise, about ${until(pace.opensAt ?? pace.resetAt)}`;
}
