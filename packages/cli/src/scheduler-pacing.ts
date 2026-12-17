import type { RunnerPlanUsage } from "@tedix/api-contract/schemas/runner-plan-usage";
import type {
	LocalExecutor,
	RoutingPolicy,
} from "@tedix/api-contract/schemas/runner-routing";
import {
	defaultPaceReservePercent,
	defaultRoutingPolicy,
} from "./lane-routing";
import { statedReset } from "./lane-route-pool";

/** One reported limit or balance, in the tool's own words. */
export interface UsageWindow {
	/** Plain name, e.g. "Weekly", "5-hour", "Credits". */
	name: string;
	/** Share of the limit used, 0-100. */
	usedPercent?: number;
	/** Share left, 0-100, when the tool reports remaining instead. */
	remainingPercent?: number;
	/** When the window resets, epoch ms. */
	resetAt?: number;
	/** Provider-reported window length, when available. */
	durationMinutes?: number;
	/** Extra plain detail, e.g. "79.85 left" or "9 of 10 sessions". */
	detail?: string;
}
export interface BudgetSnapshot {
	observedAt: number;
	source: "native" | "error" | "unknown";
	readingSource?: RunnerPlanUsage["source"];
	nativePlanUsage?: RunnerPlanUsage;
	remainingPercent?: number;
	/** True for measured window totals, false for a status-only aggregate. */
	remainingFromWindows?: boolean;
	/** Reset of a status reading; null means it has no reset of its own. */
	remainingResetAt?: number | null;
	resetAt?: number;
	estimatedCostUsd?: number;
	credits?: { balance: number; total?: number; observedAt: number };
	backoffUntil?: number;
	backoffStartedAt?: number;
	backoffKind?: "preparation" | "auth";
	providerBackoffs?: Record<string, BudgetSnapshot>;
	consecutiveLimits?: number;
	/** The plan or credit source the tool reported, e.g. "pro" or "azure". */
	plan?: string;
	/** Each limit the tool itself reports, with its reset time. */
	windows?: UsageWindow[];
	previousUsage?: UsageSample;
	usageAnchor?: UsageSample;
	subscriptionUse?: WeeklySubscriptionUse;
	/** Plain words on what the tool does or does not expose. */
	note?: string;
}
export type ExecutorBudgets = Partial<Record<LocalExecutor, BudgetSnapshot>>;

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;

export function startupCreditKey(executor: string, model: string | undefined) {
	const separator = model?.indexOf("/") ?? -1;
	return model && separator > 0
		? `${executor}/${model.slice(0, separator)}`
		: executor;
}

export function startupCreditPace(
	credit: NonNullable<RoutingPolicy["startupCredits"]>[string],
	dailySpendUsd: number | undefined,
	now: number,
) {
	const expiresAt = Date.parse(credit.expiresAt);
	const daysLeft = (expiresAt - now) / DAY_MS;
	const targetDailyUsd = daysLeft > 0 ? credit.balanceUsd / daysLeft : 0;
	return {
		expiresAt,
		exhausted: credit.balanceUsd === 0 || daysLeft <= 0,
		dailySpendUsd,
		targetDailyUsd,
		ahead:
			dailySpendUsd === undefined ? undefined : dailySpendUsd > targetDailyUsd,
	};
}

export interface WeeklySubscriptionUse {
	asOf: number;
	interactivePercent: number;
	runnerPercent: number;
}

export const subscriptionUseMaxAgeMs = 45 * 60_000;

export interface WeeklyPace {
	subscriptionUse?: WeeklySubscriptionUse;
	/** Window the pace was read from, e.g. "Weekly" or "Weekly Opus". */
	window: string;
	usedPercent: number;
	/** Most of the allowance the pace allows to be used by now. */
	allowedPercent: number;
	reservePercent: number;
	resetAt: number;
	ahead: boolean;
	burnPercentPerHour?: number;
	hoursToFloor?: number;
	forecastAhead: boolean;
	attemptExceedsReserve: boolean;
	floorReached: boolean;
	canReduce: boolean;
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

type UsageSample = Pick<
	BudgetSnapshot,
	| "observedAt"
	| "source"
	| "windows"
	| "remainingPercent"
	| "remainingFromWindows"
	| "resetAt"
	| "plan"
>;

/** Keep a rolling baseline even when probes are more frequent than an hour. */
export function withPreviousUsage(
	reading: BudgetSnapshot,
	prior: BudgetSnapshot | undefined,
): BudgetSnapshot {
	if (
		reading.source !== "native" ||
		prior?.source !== "native" ||
		prior.observedAt > reading.observedAt ||
		prior.plan !== reading.plan
	)
		return reading;
	const {
		observedAt,
		source,
		windows,
		remainingPercent,
		remainingFromWindows,
		resetAt,
		plan,
	} = prior;
	const anchor = prior.usageAnchor ?? {
		observedAt,
		source,
		windows,
		remainingPercent,
		remainingFromWindows,
		resetAt,
		plan,
	};
	const age = reading.observedAt - anchor.observedAt;
	if (age < 6 * HOUR_MS)
		return {
			...reading,
			previousUsage: age >= HOUR_MS ? anchor : prior.previousUsage,
			usageAnchor: anchor,
		};
	return {
		...reading,
		previousUsage: age <= DAY_MS ? anchor : reading.previousUsage,
		usageAnchor: undefined,
	};
}

export interface AttemptQuotaSample {
	window?: string;
	resetAt?: number;
	percent: number;
}

export function weeklyPace(
	policy: PacePolicy,
	id: string,
	budget: BudgetSnapshot | undefined,
	now = Date.now(),
	executor = id,
	attemptSamples: readonly AttemptQuotaSample[] = [],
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
	const taperHours = policy.paceTaperHours ?? 30;
	const floor = nearLimitFor(policy, id, executor);
	const resetReserve = Math.max(
		floor,
		taperHours ? Math.min(reserve, 10) : reserve,
	);
	let worst: WeeklyPace | undefined;
	let worstPressure = -Infinity;
	for (const reading of windows) {
		const hoursLeft = (reading.resetAt - now) / HOUR_MS;
		const elapsed = Math.max(0, 1 - hoursLeft / (WEEK_MS / HOUR_MS));
		const reserveNow = Math.max(
			floor,
			taperHours
				? Math.min(reserve, 10) +
						Math.max(0, reserve - 10) * Math.min(1, hoursLeft / taperHours)
				: reserve,
		);
		const allowed = Math.min(
			100 - reserveNow,
			(100 - reserveNow) * elapsed + (policy.paceLeadPercent ?? 10),
		);
		const prior = comparable.find(
			(window) =>
				window.name === reading.name && window.resetAt === reading.resetAt,
		);
		const delta = prior ? reading.usedPercent - prior.usedPercent : -1;
		const rate = delta >= 0 ? delta / elapsedHours : undefined;
		const hoursToFloor =
			rate && rate > 0
				? Math.max(
						0,
						(100 - resetReserve - reading.usedPercent) / rate -
							(now - budget.observedAt) / HOUR_MS,
					)
				: undefined;
		const forecastAhead =
			hoursToFloor !== undefined && hoursToFloor < hoursLeft;
		const samples = attemptSamples.filter(
			(sample) =>
				(!sample.window || sample.window === reading.name) &&
				(!sample.resetAt || sample.resetAt === reading.resetAt),
		);
		const attemptPercent = samples.length
			? samples.reduce((sum, sample) => sum + sample.percent, 0) /
				samples.length
			: 0;
		const usable = 100 - reserveNow - reading.usedPercent;
		const floorReached = 100 - reading.usedPercent <= floor;
		const attemptExceedsReserve =
			attemptPercent > 0 && attemptPercent >= usable;
		const pressure =
			floorReached || attemptExceedsReserve
				? Infinity
				: reading.usedPercent > allowed
					? 200 + reading.usedPercent - allowed
					: forecastAhead
						? 100 - hoursToFloor! / hoursLeft
						: reading.usedPercent - allowed;
		if (worst && pressure <= worstPressure) continue;
		worstPressure = pressure;
		worst = {
			window: reading.name,
			subscriptionUse,
			resetAt: reading.resetAt,
			usedPercent: Math.round(reading.usedPercent * 10) / 10,
			allowedPercent: Math.round(allowed * 10) / 10,
			reservePercent: Math.round(reserveNow * 10) / 10,
			ahead: reading.usedPercent > allowed || attemptExceedsReserve,
			burnPercentPerHour: rate,
			hoursToFloor,
			forecastAhead,
			attemptExceedsReserve,
			floorReached,
			canReduce:
				rate !== undefined &&
				(hoursToFloor ?? Infinity) >= 1 &&
				usable > attemptPercent,
		};
	}
	return worst;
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

/** The weekly reserve kept for interactive use, before any taper toward reset. */
export function paceReserve(
	policy: PacePolicy,
	id: string,
	budget: BudgetSnapshot | undefined,
	now: number,
) {
	const configured =
		policy.paceReservePercent?.[id] ?? defaultPaceReservePercent[id] ?? 0;
	const subscriptionUse = freshWeeklySubscriptionUse(budget, now);
	const reserve =
		configured > 0 && subscriptionUse
			? Math.min(15, Math.max(10, subscriptionUse.interactivePercent))
			: configured;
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
	attemptSamples?: readonly AttemptQuotaSample[],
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
	const pace = weeklyPace(policy, id, budget, now, executor, attemptSamples);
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
export function parseBudgetSignal(
	signal: unknown,
	now = Date.now(),
): BudgetSnapshot {
	const snapshot: BudgetSnapshot = { observedAt: now, source: "unknown" };
	const record = (value: unknown): Record<string, unknown> =>
		value && typeof value === "object" && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: {};
	const root = record(signal);
	const limits = record(root.rate_limits ?? root.rateLimits ?? signal);
	const credits = record(limits.credits ?? root.credits);
	const balance = Number(credits.balance);
	const total = Number(credits.total);
	if (
		(typeof credits.balance === "number" ||
			(typeof credits.balance === "string" && credits.balance.trim() !== "")) &&
		Number.isFinite(balance) &&
		balance >= 0
	) {
		snapshot.credits = {
			balance,
			observedAt: now,
			...(Number.isFinite(total) && total > 0 ? { total } : {}),
		};
		snapshot.source = "native";
	}
	const candidates = [
		limits.primary,
		limits.secondary,
		limits.five_hour,
		limits.seven_day,
		limits,
	];
	for (const raw of candidates) {
		const window = record(raw);
		const used = window.used_percent ?? window.utilization;
		const remaining =
			typeof window.remainingPercent === "number"
				? window.remainingPercent
				: typeof used === "number"
					? 100 - used
					: undefined;
		if (
			remaining !== undefined &&
			Number.isFinite(remaining) &&
			remaining >= 0 &&
			remaining <= 100
		) {
			snapshot.remainingPercent = Math.min(
				snapshot.remainingPercent ?? 100,
				remaining,
			);
			snapshot.source = "native";
			const reset = window.resets_at ?? window.resetAt;
			const at =
				typeof reset === "number"
					? reset * 1000
					: typeof reset === "string"
						? Date.parse(reset)
						: NaN;
			if (Number.isFinite(at))
				snapshot.resetAt = Math.max(snapshot.resetAt ?? 0, at);
		}
	}
	if (root.status === "rejected" || root.status === "allowed_warning") {
		snapshot.remainingPercent = root.status === "rejected" ? 0 : 10;
		snapshot.remainingFromWindows = false;
		snapshot.source = "native";
		snapshot.remainingResetAt = epochMs(root.resetsAt ?? root.reset_at) ?? null;
		if (snapshot.remainingResetAt !== null)
			snapshot.resetAt = snapshot.remainingResetAt;
	}
	const used = root.sessions_used,
		cap = root.session_limit;
	if (
		typeof used === "number" &&
		typeof cap === "number" &&
		cap > 0 &&
		used >= 0
	) {
		snapshot.remainingPercent = Math.max(0, (100 * (cap - used)) / cap);
		snapshot.source = "native";
	}
	if (
		typeof root.estimatedCostUsd === "number" &&
		Number.isFinite(root.estimatedCostUsd) &&
		root.estimatedCostUsd >= 0
	) {
		snapshot.estimatedCostUsd = root.estimatedCostUsd;
		snapshot.source = "native";
	}
	const usage = usageWindows(limits, root);
	if (usage.plan) snapshot.plan = usage.plan;
	if (usage.windows.length) snapshot.windows = usage.windows;
	// A nested report (Claude's unifiedWindows, Codex's per-window entries)
	// still bounds the snapshot's remaining share for routing. The measured
	// windows are the truer share than a coarse status warning, while a hard
	// refusal counts as fully spent even when a window shows headroom.
	const floor = usage.windows.reduce<number | undefined>(
		(best, window) =>
			window.usedPercent !== undefined
				? Math.min(best ?? 100, 100 - window.usedPercent)
				: best,
		undefined,
	);
	if (floor !== undefined) {
		snapshot.remainingPercent =
			root.status === "rejected"
				? Math.min(snapshot.remainingPercent ?? 100, floor)
				: floor;
		if (root.status !== "rejected") {
			snapshot.remainingFromWindows = true;
			delete snapshot.remainingResetAt;
		}
		snapshot.source = "native";
		const resets = usage.windows
			.map((window) => window.resetAt)
			.filter((at): at is number => at !== undefined);
		if (resets.length)
			snapshot.resetAt = Math.max(snapshot.resetAt ?? 0, ...resets);
	}
	return snapshot;
}

const CLAUDE_WINDOW_NAMES: Record<string, string> = {
	five_hour: "5-hour",
	seven_day: "Weekly",
	seven_day_opus: "Weekly Opus",
	seven_day_sonnet: "Weekly Sonnet",
	seven_day_overage_included: "Weekly extra usage",
	overage: "Extra usage",
};
const CODEX_WINDOW_NAMES: Record<number, string> = {
	300: "5-hour",
	10080: "Weekly",
	43200: "Monthly",
};
function epochMs(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value))
		return value > 1e12 ? value : value * 1000;
	if (typeof value === "string") {
		const at = Date.parse(value);
		return Number.isFinite(at) ? at : undefined;
	}
	return undefined;
}
/** Plan, credit source and each named window a tool reports for itself. */
function usageWindows(
	limits: Record<string, unknown>,
	root: Record<string, unknown>,
): { plan?: string; windows: UsageWindow[] } {
	const record = (value: unknown): Record<string, unknown> =>
		value && typeof value === "object" && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: {};
	const windows: UsageWindow[] = [];
	let plan: string | undefined;
	const planType = limits.plan_type ?? limits.planType;
	if (typeof planType === "string" && planType) plan = planType;
	const credits = record(limits.credits);
	if (credits.unlimited === true)
		plan = plan ? `${plan} · unlimited` : "Unlimited";
	else if (typeof credits.balance === "string" && credits.balance)
		windows.push({ name: "Credits", detail: `${credits.balance} left` });
	const limitName =
		typeof limits.limit_name === "string" && limits.limit_name
			? limits.limit_name
			: typeof limits.limit_id === "string" && limits.limit_id
				? limits.limit_id
				: undefined;
	for (const key of ["primary", "secondary"]) {
		const window = record(limits[key]);
		const used = window.used_percent ?? window.usedPercent;
		if (typeof used !== "number" || !Number.isFinite(used)) continue;
		const duration = window.window_minutes ?? window.windowDurationMins;
		const minutes = typeof duration === "number" ? duration : undefined;
		const span = minutes
			? (CODEX_WINDOW_NAMES[minutes] ?? `${minutes} minutes`)
			: key;
		const entry: UsageWindow = {
			name: limitName ? `${limitName} ${span}` : span,
			usedPercent: Math.min(100, Math.max(0, used)),
			resetAt: epochMs(window.resets_at ?? window.resetsAt ?? window.resetAt),
			...(minutes ? { durationMinutes: minutes } : {}),
		};
		windows.push(entry);
	}
	for (const key of ["five_hour", "seven_day"]) {
		const window = record(limits[key]);
		const used = window.used_percent ?? window.utilization;
		if (typeof used !== "number" || !Number.isFinite(used)) continue;
		windows.push({
			name: CLAUDE_WINDOW_NAMES[key]!,
			usedPercent: Math.min(100, Math.max(0, used)),
			resetAt: epochMs(window.resets_at ?? window.resetsAt ?? window.resetAt),
		});
	}
	const unified = record(limits.unifiedWindows);
	for (const [key, name] of Object.entries(CLAUDE_WINDOW_NAMES)) {
		const window = record(unified[key]);
		const utilization = window.utilization;
		if (typeof utilization !== "number" || !Number.isFinite(utilization))
			continue;
		windows.push({
			name,
			usedPercent: Math.min(100, Math.max(0, utilization * 100)),
			resetAt: epochMs(window.resetsAt ?? window.reset_at),
		});
	}
	const type = limits.rateLimitType ?? limits.rate_limit_type;
	if (typeof type === "string" && type && !(type in unified)) {
		windows.push({
			name: CLAUDE_WINDOW_NAMES[type] ?? type.replaceAll("_", " "),
			usedPercent:
				root.status === "rejected"
					? 100
					: typeof limits.used_percent === "number"
						? limits.used_percent
						: undefined,
			resetAt: epochMs(limits.resetsAt ?? limits.reset_at),
		});
	}
	const used = root.sessions_used,
		cap = root.session_limit;
	if (
		typeof used === "number" &&
		typeof cap === "number" &&
		cap > 0 &&
		used >= 0
	)
		windows.push({
			name: "Sessions",
			usedPercent: Math.min(100, Math.max(0, (100 * used) / cap)),
			detail: `${used} of ${cap} sessions`,
		});
	return { plan, windows };
}
/** One plain line per tool: plan or credit source, each limit used and reset. */
export function describeUsage(snapshot: BudgetSnapshot | undefined): string {
	if (!snapshot) return "";
	const parts: string[] = [];
	if (snapshot.plan) parts.push(snapshot.plan);
	for (const window of snapshot.windows ?? []) {
		const name = window.name.charAt(0).toUpperCase() + window.name.slice(1);
		if (window.usedPercent !== undefined) {
			let text = `${name}: ${Math.round(window.usedPercent)}% used`;
			if (window.detail) text += ` (${window.detail})`;
			if (window.resetAt && window.resetAt > Date.now())
				text += `, resets ${new Date(window.resetAt).toLocaleString(undefined, {
					month: "short",
					day: "numeric",
					hour: "numeric",
					minute: "2-digit",
				})}`;
			parts.push(text);
		} else if (window.detail) parts.push(`${name}: ${window.detail}`);
	}
	if (
		snapshot.credits &&
		!snapshot.windows?.some((window) => window.name === "Credits")
	)
		parts.push(
			`Credits: ${snapshot.credits.balance}${snapshot.credits.total ? ` of ${snapshot.credits.total}` : ""} left`,
		);
	if (snapshot.estimatedCostUsd !== undefined)
		parts.push(`cost $${snapshot.estimatedCostUsd.toFixed(2)} today`);
	if (!parts.length && snapshot.note) return snapshot.note;
	const text = parts.join(" · ");
	return snapshot.note ? `${text} — ${snapshot.note}` : text;
}
/** True when any reported window is at or above ~90% used. */
export function nearUsageLimit(snapshot: BudgetSnapshot | undefined): boolean {
	return (snapshot?.windows ?? []).some(
		(window) => window.usedPercent !== undefined && window.usedPercent >= 90,
	);
}
/** An absolute UTC timestamp stays meaningful in retained logs and comments. */
export function backoffEta(until: number): string {
	return new Date(until).toISOString();
}
/** Wait until the soonest window reset the tool's last reading reported. */
function nextWindowReset(
	previous: BudgetSnapshot | undefined,
	now: number,
): number | undefined {
	const resets = (previous?.windows ?? [])
		.map((window) => window.resetAt)
		.filter((at): at is number => at !== undefined && at > now);
	return resets.length ? Math.min(...resets) - now : undefined;
}
export function executorBackoff(
	message: string,
	previous?: BudgetSnapshot,
	now = Date.now(),
	backoffKind?: "preparation" | "auth",
	configuredLimit = false,
): BudgetSnapshot | undefined {
	if (
		!backoffKind &&
		!configuredLimit &&
		!/\b429\b|\b529\b|overloaded|rate.?limit|usage limit|usageLimitExceeded|limit reached|hit your limit|quota exceeded|insufficient_quota|resource_exhausted|session limit|(?:weekly|monthly|daily) (?:usage )?(?:limit|quota)|capacity exhausted|purchase more credits|out of credits|credit balance is too low|quota\b[^\n]{0,40}\bexhausted|\bexhausted\b[^\n]{0,40}\bquota|usage quota|on-demand usage|auto-?reload|insufficient (?:balance|credits?|funds)/i.test(
			message,
		)
	)
		return;
	const consecutiveLimits = (previous?.consecutiveLimits ?? 0) + 1;
	const retry = message.match(/retry[- ]after[\s:=]+(\d+)/i);
	const retryMs = retry ? Number(retry[1]) * 1000 : 0;
	// The tool's own reset time wins over the doubling guess, so a long
	// outage is not retried every hour, and the tool counts as back at once
	// when that time passes.
	const stated = statedReset(message, now);
	const until = stated.at ?? Number.NaN;
	const toolWait =
		Number.isFinite(until) && until > now && until - now < 8 * 86_400_000
			? until - now
			: 0;
	// One refusal alone must not idle a lane through a long window: when the
	// message states no exact reset — only a bare clock time, or none — a
	// first failure's wait ends at the soonest window reset the last reading
	// reported, or about an hour when no reading names one.
	// An exhausted quota stays exhausted until its stated reset, so a bare
	// clock time counts in full there.
	const exhausted =
		/quota\b[^\n]{0,40}\bexhausted|\bexhausted\b[^\n]{0,40}\bquota|usage quota|(?:weekly|monthly|daily) (?:usage )?(?:limit|quota)|insufficient (?:balance|credits?|funds)/i.test(
			message,
		);
	const singleWait =
		consecutiveLimits === 1 &&
		!stated.exact &&
		!(exhausted && toolWait > 0) &&
		!(retryMs > 0)
			? Math.min(nextWindowReset(previous, now) ?? Infinity, 60 * 60_000)
			: Number.POSITIVE_INFINITY;
	const duration = Math.min(
		Math.max(
			Number.isFinite(new Date(now + retryMs).getTime()) ? retryMs : 0,
			toolWait,
			Math.min(60 * 60_000, 60_000 * 2 ** Math.min(consecutiveLimits - 1, 6)),
		),
		singleWait,
	);
	return {
		...previous,
		source: "error",
		observedAt: now,
		consecutiveLimits,
		backoffKind,
		backoffUntil: Math.max(previous?.backoffUntil ?? 0, now + duration),
		backoffStartedAt: now,
	};
}

/**
 * The tool stayed too slow to answer through its own retries. Pause the lane
 * briefly (1, 2, 4 … 15 min) instead of trying the next ready item against
 * the same slow tool; a later successful preparation clears the pause. A
 * pause already in place is kept: runs that were preparing together fail
 * together in one outage, and that outage lengthens the pause only once.
 */
export function unavailableBackoff(
	previous: BudgetSnapshot | undefined,
	now = Date.now(),
): BudgetSnapshot {
	if ((previous?.backoffUntil ?? 0) > now) return previous!;
	const consecutiveLimits = (previous?.consecutiveLimits ?? 0) + 1;
	const duration = Math.min(
		15 * 60_000,
		60_000 * 2 ** Math.min(consecutiveLimits - 1, 4),
	);
	return {
		...previous,
		source: "error",
		observedAt: now,
		consecutiveLimits,
		backoffKind: "preparation",
		backoffUntil: Math.max(previous?.backoffUntil ?? 0, now + duration),
		backoffStartedAt: now,
	};
}
