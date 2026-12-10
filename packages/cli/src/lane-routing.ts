import localExecutorModels from "./local-executor-models.json";
import * as z from "zod";
import { LANE_PROMPT_CONTEXT_TOKENS } from "./local-model-servers";
import { readFileSync } from "node:fs";
import type { RunnerPlanUsage } from "@tedix/api-contract/schemas/runner-plan-usage";
import {
	capabilityKeys,
	findMissingCapability,
} from "@tedix/api-contract/utils/capability-match";
import {
	routeModelName,
	vendorModelName,
	threadHostProviderKey,
} from "@tedix/api-contract/utils/routing-route";
import type { ThreadHostStatus } from "./thread-host";
import type { ProviderRecent } from "./lane-tool-load";
import { agentTraits } from "./agent-traits";
import {
	BuiltInLocalExecutorSchema,
	ConfiguredLocalExecutorSchema,
	LocalExecutorSchema as executorSchema,
} from "@tedix/api-contract/schemas/local-executor";
import {
	configuredExecutor,
	executionSettings,
	effortSchema,
	localExecutors,
	parseThreadHostModel,
	RUNNER_MENU_MAX_CHOICES,
	routingPolicySchema,
	routingTierSchema,
	runnerChoiceEffort,
	type LocalExecutor,
	type RunnerModelChoice,
	type RoutingPolicy,
	type RoutingTier,
} from "@tedix/api-contract/schemas/runner-policy";

export { localExecutors };
export type { LocalExecutor, RoutingPolicy };

export const builtInExecutors = {
	codex: { name: "Codex", command: "codex" },
	"claude-code": { name: "Claude Code", command: "claude" },
	cursor: { name: "Cursor", command: "agent" },
	antigravity: { name: "Antigravity", command: "agy" },
	opencode: { name: "OpenCode", command: "opencode" },
	devin: { name: "Devin", command: "devin" },
	"thread-host": { name: "Thread host", command: undefined },
	tedi: { name: "Tedi", command: undefined },
} satisfies Record<
	z.infer<typeof BuiltInLocalExecutorSchema>,
	{
		name: string;
		command: string | undefined;
	}
>;
export function policyExecutors(policy: RoutingPolicy): LocalExecutor[] {
	return [
		...localExecutors,
		...(Object.keys(policy.executorDefinitions ?? {}).sort() as z.infer<
			typeof ConfiguredLocalExecutorSchema
		>[]),
	];
}

export function executorName(id: string, policy?: RoutingPolicy): string {
	if (Object.hasOwn(builtInExecutors, id))
		return builtInExecutors[id as keyof typeof builtInExecutors].name;
	return (policy && configuredExecutor(policy, id)?.name) ?? id;
}

export const defaultRoutingPolicy: RoutingPolicy = {
	version: 1,
	nearLimitPercent: 10,
	signalMaxAgeMs: 300_000,
	rules: [{ name: "unconfigured", tags: [], sizes: [], risks: [], routes: [] }],
	budgetFiles: {},
};
export function parseRoutingPolicy(raw: string): RoutingPolicy {
	return routingPolicySchema.parse(JSON.parse(raw));
}
export function readRoutingPolicy(path?: string): RoutingPolicy {
	return path
		? parseRoutingPolicy(readFileSync(path, "utf8"))
		: structuredClone(defaultRoutingPolicy);
}
/** A kind of task in plain words, from what a routing rule matches. */
function taskKind(rule: RoutingPolicy["rules"][number]): string {
	const criteria = [
		rule.complexities?.length
			? `complexity ${rule.complexities.join(" or ")}`
			: undefined,
		rule.priorities?.length
			? `priority ${rule.priorities.join(" or ")}`
			: undefined,
		rule.dueWithinMinutes
			? `due within ${rule.dueWithinMinutes} minutes`
			: undefined,
	].filter(Boolean);
	if (criteria.length) return `Tasks with ${criteria.join(", ")}`;
	if (!rule.tags.length && !rule.sizes.length && !rule.risks.length)
		return "Everything else";
	if (rule.risks.length || rule.sizes.includes("large"))
		return "Large or risky tasks";
	if (
		rule.sizes.includes("small") ||
		rule.tags.some((tag) => ["mechanical", "formatting", "docs"].includes(tag))
	)
		return "Small routine tasks";
	return rule.tags.length
		? `Tasks about ${rule.tags.slice(0, 2).join(" or ")}`
		: "Other tasks";
}

/** The agents eligible under a rule, in plain names. */
function eligibleAgents(
	routes: RoutingPolicy["rules"][number]["routes"],
	policy: RoutingPolicy,
): string {
	const names = routes.map((route) =>
		agentTraits(route.executor).hostedMultiProvider && route.model
			? `${executorName(route.executor, policy)} (${route.model})`
			: executorName(route.executor, policy),
	);
	return [...new Set(names)].join(", ");
}

/**
 * The routing file in plain words, matching the desktop app's wording: one
 * summary line when every rule names the same agents, or a row per kind of
 * task when they differ. No rule names, tags, model ids or budget sentence
 * unless a budget file is configured.
 */
export function describeRoutingPolicy(policy: RoutingPolicy): string[] {
	const menus = policy.rules.map((rule) => eligibleAgents(rule.routes, policy));
	const lines: string[] = [];
	const strengths = Object.entries(policy.tools ?? {});
	lines.push(
		"Clef picks from the eligible tools and model settings. If Clef cannot pick, the runner asks Jev.",
	);
	for (const [executor, tool] of strengths)
		lines.push(`${executorName(executor, policy)}: ${tool!.strengths}`);
	if (menus.every((menu) => menu === menus[0])) {
		lines.push(
			menus[0]
				? `Eligible for every kind of task: ${menus[0]}.`
				: "No routes are configured.",
		);
	} else {
		for (const [index, rule] of policy.rules.entries()) {
			lines.push(
				`${taskKind(rule)}: ${menus[index] || "no eligible routes"}.` +
					(rule.description ? ` ${rule.description}` : ""),
			);
		}
	}
	// Pacing applies to the agents and thread-host providers the rules use.
	const routed = new Set(
		policy.rules.flatMap((rule) =>
			rule.routes.flatMap((route) => [
				route.executor,
				...(route.model?.includes("/") ? [route.model.split("/", 1)[0]!] : []),
			]),
		),
	);
	const reserves = Object.entries({
		...defaultPaceReservePercent,
		...policy.paceReservePercent,
	}).filter(([id, percent]) => percent > 0 && routed.has(id));
	if (reserves.length)
		lines.push(
			`Weekly allowances are paced so each keeps its reserve until the week ends: ${reserves.map(([id, percent]) => `${executorName(id, policy)} ${percent}%`).join(", ")}. The reserve tapers before reset. A provider burning its allowance too quickly may get less work.`,
		);
	if (
		Object.values(policy.budgetFiles).some((files) => (files?.length ?? 0) > 0)
	)
		lines.push(
			`An agent counts as out of budget at ${policy.nearLimitPercent}% or less of its allowance left.`,
		);
	return lines;
}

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

/** Weekly allowances kept in reserve unless the policy sets its own share. */
export const defaultPaceReservePercent: Readonly<Record<string, number>> = {
	codex: 15,
	"claude-code": 15,
	claudeAgent: 15,
};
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

function startupCreditPace(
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

type PacePolicy = Partial<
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

function weeklyWindows(budget: BudgetSnapshot, now: number): ResetWindow[] {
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

function pacedWindows(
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
		// Thread-host headroom below all active windows can reflect a hard cap.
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
 * The note an OpenCode lane leaves when the provider rejects sign-in; the
 * dispatcher recognises this exact phrase to pause the executor instead of
 * counting a Work failure.
 */
export const PROVIDER_AUTH_FAILURE_NOTE =
	"OpenCode provider sign-in failed (provider.auth)";

/**
 * OpenCode reports a rejected provider sign-in — for example the 401 the AI
 * Gateway returns for a missing or expired token — as a `type:"error"` stream
 * event. That is a runner-side fault: the task was never tried.
 */
export function isProviderAuthFailure(message: string | undefined): boolean {
	return (
		typeof message === "string" &&
		(message.includes(PROVIDER_AUTH_FAILURE_NOTE) ||
			/provider[._\- ]?auth(?!or)|\b401\b[^\n]{0,160}\b(?:unauthorized|authentication)|\binvalid_(?:grant|rapt)\b|\breauth/i.test(
				message,
			))
	);
}

export const PROVIDER_ROUTE_FAILURE_NOTE =
	"OpenCode model route unavailable (provider.no-route)";

/** Call only on provider error events or the lane's failure marker. */
export function openCodeProviderFailureNote(
	message: string | undefined,
): string | undefined {
	if (isProviderAuthFailure(message)) return PROVIDER_AUTH_FAILURE_NOTE;
	if (message && /\bprovider\.no-route\b/.test(message))
		return PROVIDER_ROUTE_FAILURE_NOTE;
}

export class LocalExecutorCapacityError extends Error {
	override name = "LocalExecutorCapacityError";
}

export class LocalExecutorPreflightError extends LocalExecutorCapacityError {}

export interface ExecutorAvailability {
	available: boolean;
	preflightFailed?: boolean;
	modelFailures?: ReadonlyMap<string | undefined, string>;
	/** Why the route was rejected, e.g. a failed `--version` probe. */
	reason?: string;
	/**
	 * The probe could not answer in time, so the executor may well be fine.
	 * Routing waits and tries again instead of failing the Work.
	 */
	transient?: boolean;
	/** Set when the probe passed only on its longer second try. */
	slow?: string;
	threadHost?: ThreadHostStatus;
}

interface RoutingWork {
	tags?: string[];
	size?: string;
	risk?: string;
	complexity?: string;
	priority?: string;
	deadline?: string;
	capabilities?: string[];
	requiredCapabilities?: readonly string[];
	excludedExecutors?: readonly string[];
	machine?: string;
	requiresRepository?: boolean;
	requiresBrowser?: boolean;
	/** A person kept this Work on its assigned tool; it never falls through. */
	keepsTool?: boolean;
}

export function taskDifficulty(work: RoutingWork): RoutingTier {
	if (
		work.risk === "high" ||
		work.risk === "critical" ||
		work.size === "large" ||
		["hard", "complex", "high"].includes(work.complexity ?? "") ||
		work.tags?.some((tag) =>
			[
				"security",
				"migration",
				"migrations",
				"data-loss",
				"multi-area",
			].includes(tag),
		)
	)
		return "hard";
	if (
		["mechanical", "simple", "routine"].includes(work.complexity ?? "") ||
		work.size === "small" ||
		work.tags?.some((tag) =>
			["mechanical", "formatting", "docs", "wording", "triage"].includes(tag),
		)
	)
		return "mechanical";
	return "general";
}

/** Use daily picks to correct drift rather than repeatedly picking the fullest tool. */
export function balanceTools<T extends string>(
	executors: readonly T[],
	budgets: Partial<Record<T, BudgetSnapshot>>,
	policy: RoutingPolicy,
	picks: Partial<Record<T, number>>,
	now = Date.now(),
	includeUnknown = false,
	recent?: Readonly<Record<string, ProviderRecent>>,
) {
	const resources = executors.map((executor) => {
		const budget = budgets[executor];
		let allowance: number | undefined;
		if (
			budget &&
			budget.source !== "unknown" &&
			now >= budget.observedAt &&
			now - budget.observedAt <= policy.signalMaxAgeMs &&
			(budget.resetAt ?? Infinity) > now
		) {
			const weekly = budget.windows
				?.filter((window) => /weekly$/i.test(window.name))
				.map(
					(window) =>
						window.remainingPercent ??
						(window.usedPercent === undefined
							? undefined
							: 100 - window.usedPercent),
				)
				.filter((value): value is number => value !== undefined);
			allowance = weekly?.length
				? Math.min(...weekly)
				: budget.remainingPercent;
		}
		const credits = budget?.credits;
		const credit =
			credits?.total &&
			now >= credits.observedAt &&
			now - credits.observedAt <= policy.signalMaxAgeMs
				? (100 * credits.balance) / credits.total
				: undefined;
		// Paid credits back up the included subscription; a zero backup balance does not exhaust it.
		const remaining =
			allowance !== undefined || credit !== undefined
				? Math.max(0, Math.min(100, Math.max(allowance ?? 0, credit ?? 0)))
				: undefined;
		return {
			executor,
			remainingPercent: remaining ?? null,
			allowanceLeftPercent: allowance ?? null,
			credits: credits ?? null,
			picks: picks[executor] ?? 0,
		};
	});
	const measured = resources.filter((row) => row.remainingPercent !== null);
	const headroom = measured.filter((row) => row.remainingPercent! > 0);
	// A route with a reading and room left wins over one nobody has measured.
	// Unmeasured routes only stand in when no measured route has room: then
	// they count in full, and the exhausted measured ones sit out.
	const eligible = !includeUnknown
		? measured
		: headroom.length
			? measured
			: resources.filter((row) => row.remainingPercent === null);
	const weight = (row: (typeof resources)[number]) => {
		const sample = recent?.[row.executor];
		const failureShare = sample
			? sample.failedFastOrOnLimit / (sample.attempts + 2)
			: 0;
		return (row.remainingPercent ?? 100) * (1 - failureShare);
	};
	if (includeUnknown && eligible.length === 1 && weight(eligible[0]!) > 0)
		return {
			executor: eligible[0]!.executor,
			weighted: true,
			resources,
			reason:
				eligible[0]!.remainingPercent === null
					? `Provider balance chose ${eligible[0]!.executor}: no route with a usage reading has room left, so this unmeasured route stands in.`
					: `Provider balance chose ${eligible[0]!.executor}: the only route with a usage reading and room left.`,
		};
	if (eligible.length < 2 || !eligible.some((row) => weight(row) > 0))
		return {
			executor: executors[0]!,
			weighted: false,
			resources,
			reason:
				"Capacity signals missing, stale or exhausted; configured order decides.",
		};
	const totalWeight = eligible.reduce((sum, row) => sum + weight(row), 0);
	const totalPicks = eligible.reduce((sum, row) => sum + row.picks, 0);
	const shares = eligible.map((row) => ({
		...row,
		share: weight(row) / totalWeight,
	}));
	const pick = shares
		.filter((row) => row.share > 0)
		.reduce((best, row) =>
			(totalPicks + 1) * row.share - row.picks >
			(totalPicks + 1) * best.share - best.picks
				? row
				: best,
		);
	return {
		executor: pick.executor,
		weighted: true,
		resources: resources.map((row) => ({
			...row,
			share:
				shares.find((share) => share.executor === row.executor)?.share ?? null,
		})),
		reason: `${includeUnknown ? "Provider balance" : "Remaining capacity balance"} chose ${pick.executor}: ${(pick.share * 100).toFixed(1)}% share, ${pick.picks} of ${totalPicks} picks in the last day.`,
	};
}

/** The first rule a task matches; the last rule takes everything else. */
export function ruleFor(
	work: RoutingWork,
	policy: RoutingPolicy,
	now = Date.now(),
) {
	return (
		policy.rules.find(
			(row) =>
				(row.complexities === undefined ||
					row.complexities.includes(work.complexity ?? "")) &&
				(row.priorities === undefined ||
					row.priorities.includes(work.priority ?? "")) &&
				(row.dueWithinMinutes === undefined ||
					Date.parse(work.deadline ?? "") <=
						now + row.dueWithinMinutes * 60_000) &&
				(row.tags.some((tag) => work.tags?.includes(tag)) ||
					row.sizes.includes(work.size ?? "") ||
					row.risks.includes(work.risk ?? "") ||
					(!row.tags.length &&
						!row.sizes.length &&
						!row.risks.length &&
						(row.complexities || row.priorities || row.dueWithinMinutes))),
		) ?? policy.rules[policy.rules.length - 1]!
	);
}

type PolicyRoute = RoutingPolicy["rules"][number]["routes"][number];

/** One configured route's settings, ignoring which rule lists it. */
export function routeKey(route: PolicyRoute) {
	return JSON.stringify([
		route.executor,
		route.model ?? null,
		route.tier ?? null,
		route.effort ?? null,
		route.options ?? null,
	]);
}

/**
 * Which routes the runner offers Clef. `rules` offers only the first matching
 * rule's routes; `all` offers every configured route; `shadow` (the default)
 * runs on `rules` and records what Clef would pick from `all`.
 */
export function routeOffer(policy: Pick<RoutingPolicy, "routeOffer">) {
	return policy.routeOffer ?? "shadow";
}

/**
 * Every configured route, so tags, size and risk do not limit which routes
 * Work can use. The Work's own rule comes first: for a route several rules
 * list, that rule's copy and its limits apply, and the result keeps its name.
 */
export function routePool(
	work: RoutingWork,
	policy: RoutingPolicy,
	now = Date.now(),
): RoutingPolicy["rules"][number] {
	const rule = ruleFor(work, policy, now);
	const seen = new Set<string>();
	const routes = [rule, ...policy.rules.filter((row) => row !== rule)]
		.flatMap((row) => row.routes)
		.filter((route) => {
			const key = routeKey(route);
			if (seen.has(key)) return false;
			seen.add(key);
			return true;
		});
	return { ...rule, routes };
}

/**
 * Add the routes a thread host can run now for each configured model
 * through another provider, read from its own provider instances: the same
 * model name served by another provider inside an instance (OpenCode
 * "azure/gpt-6.2" and "openrouter/gpt-6.2") or by another instance of the
 * same kind. Each copy keeps the configured tier, effort and limits, so the
 * Work it may take is unchanged; Clef then weighs each provider's quota and
 * record. A configured unit cost belongs to its provider and is not copied.
 */
export function withDiscoveredThreadHostRoutes(
	policy: RoutingPolicy,
	providers: ThreadHostStatus["providers"],
): RoutingPolicy {
	const ready = providers.filter(
		(provider) => provider.available && provider.models?.length,
	);
	if (!ready.length) return policy;
	const kindOf = new Map(
		providers.map((provider) => [provider.id, provider.driver ?? provider.id]),
	);
	const alternatives = (model: string | undefined): string[] => {
		let selected: ReturnType<typeof parseThreadHostModel>;
		try {
			selected = parseThreadHostModel(model);
		} catch {
			return [];
		}
		const kind = kindOf.get(selected.provider);
		if (!kind) return [];
		const name = routeModelName(selected.model);
		return ready
			.filter((provider) => (provider.driver ?? provider.id) === kind)
			.flatMap((provider) =>
				provider.models!.flatMap((row) =>
					routeModelName(row.id) === name && !/\s/.test(row.id)
						? [`${provider.id}/${row.id}`]
						: [],
				),
			)
			.filter((candidate) => candidate !== model);
	};
	let changed = false;
	const rules = policy.rules.map((rule) => {
		const seen = new Set(rule.routes.map(routeKey));
		const routes = rule.routes.flatMap((route) => {
			if (!agentTraits(route.executor).hostedMultiProvider) return [route];
			const copies = alternatives(route.model).flatMap((model) => {
				const copy = { ...route, model };
				const key = routeKey(copy);
				if (seen.has(key)) return [];
				seen.add(key);
				return [copy];
			});
			return [route, ...copies];
		});
		if (routes.length === rule.routes.length) return rule;
		changed = true;
		return { ...rule, routes };
	});
	const tool = policy.tools?.["thread-host"];
	let menu = tool?.menu;
	if (menu) {
		const choiceKey = (choice: RunnerModelChoice) =>
			JSON.stringify([
				choice.model,
				runnerChoiceEffort(choice) ?? null,
				choice.difficulty ?? null,
			]);
		const seen = new Set(menu.map(choiceKey));
		const added: RunnerModelChoice[] = [];
		for (const choice of menu) {
			for (const model of alternatives(choice.model)) {
				const { unitCost: _ownPrice, ...copy } = { ...choice, model };
				const key = choiceKey(copy);
				if (seen.has(key)) continue;
				seen.add(key);
				added.push(copy);
			}
		}
		if (added.length) {
			changed = true;
			menu = [...menu, ...added].slice(
				0,
				Math.max(menu.length, RUNNER_MENU_MAX_CHOICES),
			);
		}
	}
	if (!changed) return policy;
	return {
		...policy,
		rules,
		...(tool && menu !== tool.menu
			? { tools: { ...policy.tools, "thread-host": { ...tool, menu } } }
			: {}),
	};
}

/** A direct harness's own model list, grouped by the provider serving each model. */
export type NativeModelCatalog = ReadonlyArray<{
	provider: string;
	models: readonly string[];
}>;

/**
 * Add the routes a direct harness can run now, read from its own model
 * catalog (OpenCode's configured providers, Devin's models). In each rule
 * that already lists the harness, every model the rule configures on any
 * harness is also offered through each catalog provider serving that model
 * name, at the configured tier. The copy keeps the harness's own route in
 * that rule for effort, permission, limits and capabilities, so it launches
 * with settings that harness accepts. A harness with an owner menu offers
 * only that menu, so there each menu choice is offered through the
 * harness's other providers instead.
 */
export function withDiscoveredDirectRoutes(
	policy: RoutingPolicy,
	executor: LocalExecutor,
	catalog: NativeModelCatalog,
): RoutingPolicy {
	const traits = agentTraits(executor);
	// A policy `opencodeModel` pin keeps the harness on that one model.
	if (traits.providerPrefixedModel && policy.opencodeModel) return policy;
	const served = new Map<string, string[]>();
	for (const { provider, models } of catalog)
		for (const id of models) {
			if (!id || /\s/.test(id) || /\s|\//.test(provider)) continue;
			const name = routeModelName(id).toLowerCase();
			const model = traits.providerPrefixedModel ? `${provider}/${id}` : id;
			served.set(name, [...(served.get(name) ?? []), model]);
		}
	if (!served.size) return policy;
	const alternatives = (model: string | undefined) =>
		model
			? (served.get(routeModelName(model).toLowerCase()) ?? []).filter(
					(candidate) => candidate !== model,
				)
			: [];
	const tool = policy.tools?.[executor];
	let changed = false;
	const rules = policy.rules.map((rule) => {
		const own = rule.routes.filter((route) => route.executor === executor);
		if (!own.length) return rule;
		const seen = new Set(
			own.map((route) => JSON.stringify([route.model ?? null, route.tier])),
		);
		const added: PolicyRoute[] = [];
		// Another harness's model is offered through rules only, so not where
		// a menu decides what this harness runs.
		for (const source of tool?.menu ? own : rule.routes) {
			const template = source.executor === executor ? source : own[0]!;
			for (const model of alternatives(source.model)) {
				const key = JSON.stringify([model, source.tier]);
				if (seen.has(key)) continue;
				seen.add(key);
				const { tier: _tier, ...settings } = template;
				added.push({
					...settings,
					model,
					...(source.tier ? { tier: source.tier } : {}),
				});
			}
		}
		if (!added.length) return rule;
		changed = true;
		return { ...rule, routes: [...rule.routes, ...added] };
	});
	let menu = tool?.menu;
	if (menu) {
		const choiceKey = (choice: RunnerModelChoice) =>
			JSON.stringify([
				choice.model,
				runnerChoiceEffort(choice) ?? null,
				choice.difficulty ?? null,
			]);
		const seen = new Set(menu.map(choiceKey));
		const added: RunnerModelChoice[] = [];
		for (const choice of menu)
			for (const model of alternatives(choice.model)) {
				const { unitCost: _ownPrice, ...copy } = { ...choice, model };
				const key = choiceKey(copy);
				if (seen.has(key)) continue;
				seen.add(key);
				added.push(copy);
			}
		if (added.length) {
			changed = true;
			menu = [...menu, ...added].slice(
				0,
				Math.max(menu.length, RUNNER_MENU_MAX_CHOICES),
			);
		}
	}
	if (!changed) return policy;
	return {
		...policy,
		rules,
		...(tool && menu !== tool.menu
			? { tools: { ...policy.tools, [executor]: { ...tool, menu } } }
			: {}),
	};
}

export interface StatedReset {
	/** The time the tool's own limit message names, if any. */
	at: number | undefined;
	/**
	 * A date-bearing statement — a full date, epoch or ISO time — names an
	 * exact reset. A bare clock time ("resets 9pm") guesses at the day, so
	 * a single failure does not wait on it past the next window.
	 */
	exact: boolean;
}

/**
 * When a tool says it works again, read from its own limit message, as a
 * time. Codex: "try again at Nov 23rd, 2026 12:18 AM". Claude Code: "usage
 * limit reached|1732321080" or "resets 9pm" / "resets at 3:30 AM". Any tool:
 * "resets at <ISO time>". Clock times are this Mac's local time; a time
 * already past today means tomorrow.
 */
export function statedReset(message: string, now = Date.now()): StatedReset {
	const codex = message.match(
		/try again (?:at|after) ([A-Z][a-z]{2,8} \d{1,2})(?:st|nd|rd|th)?,? (\d{4}),? (\d{1,2}:\d{2}(?: ?[AP]M)?)/,
	);
	if (codex) {
		const at = Date.parse(`${codex[1]}, ${codex[2]} ${codex[3]}`);
		if (Number.isFinite(at)) return { at, exact: true };
	}
	const epoch = message.match(/limit reached\|(\d{10})\b/i);
	if (epoch) return { at: Number(epoch[1]) * 1000, exact: true };
	const iso = message.match(
		/\bresets?(?: at)? (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))/i,
	);
	if (iso && Number.isFinite(Date.parse(iso[1]!)))
		return { at: Date.parse(iso[1]!), exact: true };
	const clock = message.match(
		/\bresets?(?: at)? (\d{1,2})(?::(\d{2}))? ?([ap])\.?m\b/i,
	);
	if (clock) {
		const hour =
			(Number(clock[1]) % 12) + (clock[3]!.toLowerCase() === "p" ? 12 : 0);
		const at = new Date(now);
		at.setHours(hour, Number(clock[2] ?? 0), 0, 0);
		if (at.getTime() <= now) at.setDate(at.getDate() + 1);
		return { at: at.getTime(), exact: false };
	}
	return { at: undefined, exact: false };
}

export function statedResetAt(
	message: string,
	now = Date.now(),
): number | undefined {
	return statedReset(message, now).at;
}

const routingTiers = routingTierSchema.options;

function nextRoutingTier(tier: RoutingTier): RoutingTier {
	return routingTiers[routingTiers.indexOf(tier) + 1] ?? "hard";
}

/** The provider key of a thread-host route, such as "opencode/azure". */
export function threadHostRouteProvider(model: string | undefined) {
	const selected = parseThreadHostModel(model);
	return threadHostProviderKey(selected.provider, selected.model);
}

/**
 * Model servers that run on one machine, by provider key ("opencode/lmstudio"):
 * whether the organization switched each on, and the models it is serving on
 * this machine now (none when it is not running here).
 */
export type LocalModelServers = ReadonlyMap<
	string,
	{
		enabled: boolean;
		models: readonly string[];
		/** Loaded context in tokens, by model id, where the server reported it. */
		contexts?: ReadonlyMap<string, number>;
	}
>;

/**
 * Why this machine cannot run a route on a local model server, or undefined
 * when it can or the route uses none. A hosted OpenCode model
 * ("opencode/lmstudio/qwen3") and a direct OpenCode model ("lmstudio/qwen3")
 * both name the server as their namespace.
 */
export function localModelGap(
	executor: string,
	model: string | undefined,
	servers: LocalModelServers | undefined,
): string | undefined {
	if (!servers?.size || !model) return undefined;
	const traits = agentTraits(executor);
	const instance = traits.hostedMultiProvider
		? model.slice(0, Math.max(0, model.indexOf("/")))
		: traits.providerFromModelPrefix
			? executor
			: "";
	const rest = traits.hostedMultiProvider
		? model.slice(instance.length + 1)
		: model;
	const slash = rest.indexOf("/");
	if (!instance || slash <= 0) return undefined;
	const key = `${instance}/${rest.slice(0, slash)}`;
	const server = servers.get(key);
	if (!server) return undefined;
	if (!server.enabled)
		return `${key}: this local model server is switched off for the organization`;
	const id = rest.slice(slash + 1);
	if (!server.models.includes(id))
		return `${key}: ${id} is not running on this machine`;
	const context = server.contexts?.get(id);
	return context !== undefined && context < LANE_PROMPT_CONTEXT_TOKENS
		? `${key}/${id}: its loaded context of ${context.toLocaleString("en-US")} tokens is too small for the lane prompt (needs ${LANE_PROMPT_CONTEXT_TOKENS.toLocaleString("en-US")}); load it with a larger context`
		: undefined;
}

/**
 * The thread-host model for a pin naming a local model server's model, with
 * or without its OpenCode instance ("lmstudio/qwen3" is
 * "opencode/lmstudio/qwen3"), or undefined for any other model.
 */
function pinnedLocalModel(
	model: string,
	servers: LocalModelServers | undefined,
): string | undefined {
	for (const key of servers?.keys() ?? []) {
		if (model.startsWith(`${key}/`)) return model;
		const slash = key.indexOf("/");
		if (model.startsWith(`${key.slice(slash + 1)}/`))
			return `${key.slice(0, slash)}/${model}`;
	}
	return undefined;
}

function routeMatchesModel(
	route: RoutingPolicy["rules"][number]["routes"][number],
	model: string,
) {
	return (
		route.model === model ||
		(route.executor === "thread-host" &&
			route.model &&
			parseThreadHostModel(route.model).model === model)
	);
}

function routingProviderCapacity(
	provider: string,
	allowance: number | undefined,
	quota: BudgetSnapshot | undefined,
	backoffUntil: number,
	recent: ProviderRecent | undefined,
	now: number,
) {
	const resetAt = Math.min(
		...[quota?.resetAt, ...(quota?.windows ?? []).map((w) => w.resetAt)].filter(
			(t): t is number => t !== undefined && Number.isFinite(t) && t > now,
		),
	);
	return {
		provider,
		allowanceLeftPercent:
			allowance === undefined ? null : Math.max(0, Math.min(100, allowance)),
		resetsAt: Number.isFinite(resetAt) ? new Date(resetAt).toISOString() : null,
		backoffUntil: backoffUntil ? new Date(backoffUntil).toISOString() : null,
		recentAttempts: recent?.attempts ?? 0,
		fastOrLimitFailureShare: recent?.attempts
			? recent.failedFastOrOnLimit / recent.attempts
			: 0,
	};
}

export function routeLocalWork(
	work: RoutingWork & {
		executor: string;
		/** Work item id for model pins. */
		id?: string;
		/**
		 * The exact executor+model the Work's dispatch plan requires. A
		 * declared requirement wins over the assigned executor and any local
		 * workModels pin; the server refuses a session on anything else.
		 */
		required?: { executor: string; model: string };
	},
	policy: RoutingPolicy,
	available: Partial<Record<LocalExecutor, ExecutorAvailability>>,
	budgets: ExecutorBudgets,
	now = Date.now(),
	options?: {
		modelChoice?: RunnerModelChoice;
		paceFallbackMenu?: readonly RunnerModelChoice[];
		picks?: Partial<Record<LocalExecutor, number>>;
		attemptSamples?: (
			executor: string,
			model: string | undefined,
		) => readonly AttemptQuotaSample[];
		creditDailySpendUsd?: ReadonlyMap<string, number>;
		providerPicks?: Record<string, number>;
		providerRecent?: (
			executor: LocalExecutor,
			provider: string,
		) => ProviderRecent | undefined;
		retry?: {
			tier: RoutingTier;
			provider?: string;
			capacityRefused?: boolean;
			environmentFailure?: boolean;
		};
		/** `all` draws routes from every rule instead of the matching one. */
		offer?: "rules" | "all";
		/** A route on one of these servers runs only where it serves the model. */
		localModels?: LocalModelServers;
	},
) {
	const rule =
		options?.offer === "all"
			? routePool(work, policy, now)
			: ruleFor(work, policy, now);
	const difficulty = taskDifficulty(work);
	const executorKind = work.required?.executor ?? work.executor;
	const configuredTiers = rule.routes.some((route) => route.tier);
	const tiered =
		configuredTiers &&
		(executorKind === "thread-host" || executorKind === "any-local");
	const startAt = Math.max(
		routingTiers.indexOf(difficulty),
		options?.retry
			? routingTiers.indexOf(
					options.retry.capacityRefused || options.retry.environmentFailure
						? options.retry.tier
						: nextRoutingTier(options.retry.tier),
				)
			: 0,
	);
	// Tiered policies treat local model pins as preferences unless Work is kept.
	const modelPins = (policy.workModels ?? []).filter(
		(pin) => pin.workItemId === work.id,
	);
	const hardRoute = !!work.required || !!work.keepsTool;
	const pins = work.required
		? [work.required]
		: tiered && !hardRoute
			? []
			: modelPins;
	const pinnedExecutors = [...new Set(pins.map((pin) => pin.executor))];
	const assigned = rule.routes.filter(
		(route) => route.executor === executorKind,
	);
	// The menu lists no local model server's models; a pin to one is its route.
	for (const pin of pins) {
		const model =
			pin.executor === executorKind &&
			agentTraits(executorKind).hostedMultiProvider
				? pinnedLocalModel(pin.model, options?.localModels)
				: undefined;
		if (model && !assigned.some((route) => routeMatchesModel(route, pin.model)))
			assigned.push({ executor: executorSchema.parse(executorKind), model });
	}
	// A thread-host pin names the exact model its session must report, whatever
	// harness serves it (for example opencode/lmstudio/...). No configured route
	// for it still routes to it; admission refuses any other model.
	if (
		work.required &&
		work.required.executor === executorKind &&
		agentTraits(executorKind).hostedMultiProvider &&
		!assigned.some((route) => routeMatchesModel(route, work.required!.model))
	)
		try {
			parseThreadHostModel(work.required.model);
			assigned.push({
				executor: executorSchema.parse(executorKind),
				model: work.required.model,
			});
		} catch {
			// Not a provider/model name: no route can serve it.
		}
	const fallback = policy.rules
		.flatMap((row) => row.routes)
		.find((route) => route.executor === executorKind);
	let primary =
		executorKind === "any-local"
			? rule.routes
			: executorKind === "thread-host" && assigned.length
				? assigned
				: [
						assigned[0] ??
							fallback ?? { executor: executorSchema.parse(executorKind) },
					];
	if (work.required && agentTraits(executorKind).hostedMultiProvider) {
		const exactRoutes = primary.filter((route) =>
			routeMatchesModel(route, work.required!.model),
		);
		if (exactRoutes.length) primary = exactRoutes;
	}
	if (primary.length === 0)
		throw new Error(
			`No routes configured for ${rule.name}; set an organization runner policy or pass --routing-config for a machine override`,
		);
	const modelChoice =
		pins.length || executorKind === "any-local"
			? undefined
			: options?.modelChoice;
	const chosenRoute =
		modelChoice &&
		primary.find(
			(route) =>
				route.executor === executorKind &&
				route.executor === "thread-host" &&
				route.model?.split("/", 1)[0] === modelChoice.model.split("/", 1)[0],
		);
	if (modelChoice && primary[0] && !tiered) {
		const base = chosenRoute || primary[0];
		const { reasoningEffort, effort, ...otherOptions } =
			chosenRoute?.options ?? {};
		const options = { ...otherOptions, ...modelChoice.options };
		primary = [
			{
				...base,
				model: modelChoice.model,
				effort: modelChoice.effort,
				options: Object.keys(options).length ? options : undefined,
			},
		];
	}
	// Untiered rules retain their existing assignment and pin behavior.
	const spares =
		executorKind === "any-local" || pins.length || work.keepsTool || modelChoice
			? []
			: rule.routes.filter((route) => !primary.includes(route));
	let capacityPaused = false;
	let preflightPaused = false;
	// True when the assigned tool itself cannot start Work (probe or model
	// failure): the item waits on its own tool or a server reassignment
	// rather than falling through to a spare route.
	let stayOnTool = false;
	const rejected: string[] = [];
	const candidates: {
		route: (typeof primary)[number];
		skipped: string[];
		model: string | undefined;
		headroom?: number;
		provider?: string;
		providerCapacity?: ReturnType<typeof routingProviderCapacity>;
		recent?: ProviderRecent;
		pace?: WeeklyPace;
		creditPace?: ReturnType<typeof startupCreditPace>;
		reduced?: boolean;
		paceFallbackChoice?: RunnerModelChoice;
	}[] = [];
	const reduced: typeof candidates = [];
	const paceBlockedProviders = new Set<string>();
	const startingModelChoice = modelChoice;
	const consider = (
		route: (typeof primary)[number],
		isPrimary: boolean,
		lowerTier = false,
		paceFallbackChoice?: RunnerModelChoice,
	) => {
		const modelChoice = lowerTier ? undefined : startingModelChoice;
		if (work.excludedExecutors?.includes(route.executor)) {
			rejected.push(
				`${route.executor}: reported the current capability blocker`,
			);
			return;
		}
		const pinned = pins.find((pin) => pin.executor === route.executor)?.model;
		// A pin to a model this route does not name runs on the pinned model.
		if (
			pinned &&
			route.model &&
			agentTraits(route.executor).hostedMultiProvider &&
			!routeMatchesModel(route, pinned)
		)
			route = { ...route, model: pinned };
		if (pins.length && pinned === undefined) {
			rejected.push(
				`${route.executor}: Work ${work.id} pins its model to ${pinnedExecutors.join(", ")}`,
			);
			return;
		}
		const tier =
			!route.tier && !pins.length && !modelChoice
				? policy.tools?.[route.executor]?.menu?.find(
						(choice) => choice.difficulty === difficulty,
					)
				: undefined;
		if (tier) {
			const { reasoningEffort, effort, ...otherOptions } = route.options ?? {};
			const options = { ...otherOptions, ...tier.options };
			route = {
				...route,
				model: tier.model,
				effort: tier.effort,
				options: Object.keys(options).length ? options : undefined,
			};
		}
		const definition = configuredExecutor(policy, route.executor);
		if (
			ConfiguredLocalExecutorSchema.safeParse(route.executor).success &&
			!definition
		) {
			rejected.push(`${route.executor}: no configured executor definition`);
			return;
		}
		const budget = budgets[route.executor];
		// The direct executor's flat near-limit requires a recent reading.
		const fresh =
			budget !== undefined && now - budget.observedAt <= policy.signalMaxAgeMs;
		const model =
			modelChoice?.model ??
			tier?.model ??
			(route.executor === "thread-host" && route.model
				? route.model
				: pinned) ??
			(route.executor === "tedi"
				? policy.tedi
				: route.executor === "opencode"
					? (policy.opencodeModel ??
						route.model ??
						rule.routes.find((r) => r.executor === "opencode")?.model)
					: (route.model ??
						definition?.model ??
						(route.executor === "devin"
							? "swe-2-1-high"
							: route.executor === "antigravity"
								? localExecutorModels.antigravity
								: undefined)));
		const probe = available[route.executor];
		const modelFailure = probe?.modelFailures?.get(model);
		if (modelFailure) {
			preflightPaused = true;
			if (isPrimary) stayOnTool = true;
			rejected.push(`${route.executor}: ${modelFailure}`);
			return;
		}
		// Another machine may serve this local model; this one leaves it there.
		const localGap = localModelGap(route.executor, model, options?.localModels);
		if (localGap) {
			capacityPaused = true;
			rejected.push(localGap);
			return;
		}
		if (!probe?.available) {
			if (probe?.transient) capacityPaused = true;
			if (probe?.preflightFailed) preflightPaused = true;
			if (isPrimary) stayOnTool = true;
			rejected.push(`${route.executor}: ${probe?.reason ?? "unavailable"}`);
			return;
		}
		if ((budget?.backoffUntil ?? 0) > now) {
			capacityPaused = true;
			rejected.push(
				`${route.executor}: ${budget?.backoffKind === "preparation" ? "native setup" : budget?.backoffKind === "auth" ? "provider sign-in" : "budget"} backoff until ${new Date(budget!.backoffUntil!).toISOString()}`,
			);
			return;
		}
		const executorAllowance = allowanceForRouting(
			policy,
			route.executor,
			budget,
			now,
			undefined,
			route.executor,
			options?.attemptSamples?.(route.executor, model),
		);
		// Backup credits can absorb a spent included window unless the operator set a floor.
		const nearLimitLeft =
			(!agentTraits(route.executor).planLimits?.backupCredits ||
				policy.nearLimitPercentByExecutor?.[route.executor] !== undefined) &&
			fresh
				? executorAllowance.nearLimitLeft
				: undefined;
		if (
			nearLimitLeft !== undefined &&
			nearLimitLeft <= nearLimitFor(policy, route.executor)
		) {
			capacityPaused = true;
			rejected.push(
				`${route.executor}: ${nearLimitLeft}% remaining is at or below the ${nearLimitFor(policy, route.executor)}% near-limit` +
					(budget?.resetAt !== undefined
						? ` until ${new Date(budget.resetAt).toISOString()}`
						: ""),
			);
			return;
		}
		// Thread-host providers are paced below, from their own quota.
		let pace = executorAllowance.pace;
		const capabilities = new Set(route.capabilities ?? []);
		if (work.machine) capabilities.add(`machine:${work.machine}`);
		if (route.executor === "thread-host" && probe.threadHost) {
			capabilities.add(
				`thread-host-environment:${probe.threadHost.environmentId}`,
			);
			if (!probe.threadHost.capabilities.includes("browser-use"))
				capabilities.delete("browser-use");
		}
		if (
			work.requiresBrowser &&
			!capabilities.has("browser-use") &&
			!capabilities.has("computer-use") &&
			!probe.threadHost?.capabilities.includes("browser-use")
		) {
			rejected.push(
				`${route.executor}: has no browser or computer use capability`,
			);
			return;
		}
		if (work.capabilities?.some((need) => !capabilities.has(need))) {
			rejected.push(`${route.executor}: lacks a required runner capability`);
			return;
		}
		if (work.requiredCapabilities?.length) {
			const missing = findMissingCapability(
				work.requiredCapabilities,
				capabilityKeys(capabilities),
			);
			if (missing !== undefined) {
				rejected.push(
					`${route.executor}: lacks required capability ${missing}`,
				);
				return;
			}
		}
		let headroom: number | undefined;
		let providerId: string | undefined;
		const traits = agentTraits(route.executor);
		let providerName =
			definition?.provider ??
			traits.provider ??
			(traits.providerFromModelPrefix && model?.includes("/")
				? model.split("/", 1)[0]
				: undefined);
		let quota =
			fresh && (budget?.resetAt ?? Infinity) > now ? budget : undefined;
		let allowanceLeft = quota?.remainingPercent;
		let backoffUntil = budget?.backoffUntil ?? 0;
		if (route.executor === "thread-host") {
			if (work.requiresRepository === false) {
				rejected.push("thread-host: needs a registered Git project");
				return;
			}
			let selected: ReturnType<typeof parseThreadHostModel>;
			try {
				selected = parseThreadHostModel(model);
			} catch (error) {
				if (isPrimary) stayOnTool = true;
				rejected.push(String(error));
				return;
			}
			if (
				pinned &&
				pinned !== selected.model &&
				pinned !== `${selected.provider}/${selected.model}`
			) {
				if (isPrimary) stayOnTool = true;
				rejected.push(`thread-host: Work requires model ${pinned}`);
				return;
			}
			// Inside one instance, each model namespace is its own provider
			// with its own backoff and failure record ("opencode/azure").
			const providerKey = threadHostProviderKey(
				selected.provider,
				selected.model,
			);
			providerId = providerKey;
			const provider = probe.threadHost?.providers.find(
				(row) => row.id === selected.provider,
			);
			if (!provider?.available) {
				capacityPaused = true;
				rejected.push(
					`thread-host/${selected.provider}: provider is unavailable`,
				);
				return;
			}
			// An instance-wide backoff (sign-in, setup) holds every provider in it.
			const backoff = [
				budget?.providerBackoffs?.[providerKey],
				providerKey === selected.provider
					? undefined
					: budget?.providerBackoffs?.[selected.provider],
			].reduce<BudgetSnapshot | undefined>(
				(latest, row) =>
					(row?.backoffUntil ?? 0) > (latest?.backoffUntil ?? 0) ? row : latest,
				undefined,
			);
			backoffUntil = backoff?.backoffUntil ?? 0;
			if (backoffUntil > now) {
				capacityPaused = true;
				rejected.push(
					`thread-host/${providerKey}: ${backoff?.backoffKind === "auth" ? "provider sign-in" : backoff?.backoffKind === "preparation" ? "native setup" : "budget"} backoff until ${new Date(backoffUntil).toISOString()}`,
				);
				return;
			}
			headroom = provider.headroom(selected.model, now, policy.signalMaxAgeMs);
			quota = provider.quota?.(selected.model);
			allowanceLeft = headroom;
			providerName = providerId;
			const allowance = allowanceForRouting(
				policy,
				selected.provider,
				quota,
				now,
				headroom,
				route.executor,
				options?.attemptSamples?.(route.executor, model),
			);
			pace = allowance.pace;
			const nearLimitLeft = allowance.nearLimitLeft;
			if (
				headroom === 0 ||
				(nearLimitLeft !== undefined &&
					nearLimitLeft <=
						nearLimitFor(policy, selected.provider, route.executor))
			) {
				capacityPaused = true;
				rejected.push(
					`thread-host/${selected.provider}: ${headroom === 0 ? 0 : nearLimitLeft}% remaining is at or below the near-limit`,
				);
				return;
			}
		}
		const recent = providerName
			? options?.providerRecent?.(route.executor, providerName)
			: undefined;
		if (allowanceLeft === undefined)
			backoffUntil = Math.max(
				backoffUntil,
				recent?.fastFailureBackoffUntil ?? 0,
			);
		if (backoffUntil > now) {
			capacityPaused = true;
			rejected.push(
				`${route.executor}/${providerName}: repeated fast failures; backoff until ${new Date(backoffUntil).toISOString()}`,
			);
			return;
		}
		const creditKey = startupCreditKey(route.executor, model);
		const credit = policy.startupCredits?.[creditKey];
		const creditPace = credit
			? startupCreditPace(
					credit,
					options?.creditDailySpendUsd?.get(creditKey),
					now,
				)
			: undefined;
		if (creditPace?.exhausted) {
			capacityPaused = true;
			rejected.push(
				`${creditKey}: startup credits ${creditPace.expiresAt <= now ? "expired" : "are exhausted"}`,
			);
			return;
		}
		let steppedDown = false;
		if (pace?.ahead || pace?.forecastAhead || pace?.floorReached) {
			if (
				!work.required &&
				!modelChoice &&
				!pins.length &&
				!pace.floorReached &&
				pace.canReduce
			) {
				const effortOrder = ["low", "medium", "high", "xhigh", "max"];
				if (lowerTier) {
					steppedDown = true;
				} else if (providerId) {
					const key = route.options?.reasoningEffort
						? "reasoningEffort"
						: "effort";
					const current = effortOrder.indexOf(String(route.options?.[key]));
					const lower = rule.routes.find(
						(option) =>
							option.executor === route.executor &&
							option.model === model &&
							effortOrder.indexOf(String(option.options?.[key])) ===
								current - 1,
					);
					if (current > 0 && lower?.options) {
						route = {
							...route,
							options: { ...route.options, [key]: lower.options[key]! },
						};
						steppedDown = true;
					}
				} else if (
					!definition &&
					agentTraits(route.executor).supportsReasoningEffort &&
					!route.options?.effort &&
					!route.options?.reasoningEffort
				) {
					const { effort } = executionSettings(route.executor, route);
					const current = effortOrder.indexOf(effort ?? "");
					if (current > 0) {
						route = {
							...route,
							effort: effortSchema.parse(effortOrder[current - 1]),
						};
						steppedDown = true;
					}
				}
			}
			if (
				pace.floorReached ||
				((pace.ahead || pace.forecastAhead) && !steppedDown)
			) {
				if (
					providerId &&
					!pace.floorReached &&
					(pace.canReduce || pace.attemptExceedsReserve)
				)
					paceBlockedProviders.add(providerId);
				capacityPaused = true;
				const reason = pace.floorReached
					? "at the weekly allowance floor"
					: pace.attemptExceedsReserve
						? "estimated Attempt use exceeds weekly headroom"
						: pace.ahead
							? "ahead of weekly pace"
							: "forecast to hit the weekly floor before reset";
				rejected.push(
					`${providerId ? `thread-host/${providerId}` : route.executor}: ${reason}; ${describePace(pace)}`,
				);
				return;
			}
		}
		(steppedDown ? reduced : candidates).push({
			route,
			headroom,
			pace,
			creditPace,
			provider: providerId,
			providerCapacity: providerName
				? routingProviderCapacity(
						providerName,
						allowanceLeft,
						quota,
						backoffUntil,
						recent,
						now,
					)
				: undefined,
			recent,
			reduced: steppedDown || lowerTier,
			paceFallbackChoice,
			skipped: [...rejected],
			model,
		});
	};
	let preference: (typeof candidates)[number] | undefined;
	if (tiered) {
		const routes = hardRoute ? assigned : rule.routes;
		const retryProvider =
			hardRoute ||
			options?.retry?.capacityRefused ||
			options?.retry?.environmentFailure
				? undefined
				: options?.retry?.provider;
		const eligible = routes.filter((route) => {
			if (work.required && !routeMatchesModel(route, work.required.model))
				return false;
			// A retry after a provider failure tries another provider; a
			// failure recorded for a whole instance skips all of it.
			if (!retryProvider || !agentTraits(route.executor).hostedMultiProvider)
				return true;
			const key = threadHostRouteProvider(route.model);
			return key !== retryProvider && key.split("/", 1)[0] !== retryProvider;
		});
		// A menu choice's own tier wins over the label tier.
		const choiceTier = modelChoice?.difficulty ?? routingTiers[startAt]!;
		const paceFallbackMenu = modelChoice && options?.paceFallbackMenu;
		const exact = work.required || modelChoice || pins.length;
		let startingRoutes = modelChoice
			? eligible.filter(
					(route) =>
						route.executor === executorKind &&
						route.tier === modelChoice.difficulty &&
						route.model === modelChoice.model &&
						runnerChoiceEffort({ ...route, model: modelChoice.model }) ===
							runnerChoiceEffort(modelChoice),
				)
			: eligible;
		// The owner's menu may offer a model the rule lists at this tier through
		// another provider: Bedrock "us.anthropic.claude-opus-5-5" for Claude
		// plan "claude-opus-5-5". It runs with that route's limits and the
		// menu choice's own effort.
		if (modelChoice && !startingRoutes.length) {
			const template = eligible.find(
				(route) =>
					route.executor === executorKind &&
					agentTraits(route.executor).hostedMultiProvider &&
					route.tier === modelChoice.difficulty &&
					route.model !== undefined &&
					vendorModelName(route.model) === vendorModelName(modelChoice.model),
			);
			const onMenu =
				template &&
				policy.tools?.[template.executor]?.menu?.some(
					(choice) =>
						choice.model === modelChoice.model &&
						choice.difficulty === modelChoice.difficulty &&
						runnerChoiceEffort(choice) === runnerChoiceEffort(modelChoice),
				);
			if (template && onMenu) {
				const { reasoningEffort, effort, ...otherOptions } =
					template.options ?? {};
				const options = { ...otherOptions, ...modelChoice.options };
				startingRoutes = [
					{
						...template,
						model: modelChoice.model,
						effort: modelChoice.effort,
						options: Object.keys(options).length ? options : undefined,
					},
				];
			}
		}
		const groups = exact
			? [startingRoutes]
			: [
					...routingTiers
						.slice(startAt)
						.map((tier) => eligible.filter((route) => route.tier === tier)),
					eligible.filter((route) => !route.tier),
				];
		for (const [index, group] of groups.entries()) {
			paceBlockedProviders.clear();
			for (const route of group) consider(route, false);
			if (candidates.length || reduced.length) break;
			// A lower tier must be explicitly configured for the same provider.
			if (
				((!exact && !hardRoute) || paceFallbackMenu) &&
				!options?.retry &&
				difficulty !== "hard" &&
				paceBlockedProviders.size
			) {
				const lower = routingTiers
					.slice(
						0,
						modelChoice ? routingTiers.indexOf(choiceTier) : startAt + index,
					)
					.reverse();
				for (const tier of lower) {
					for (const route of eligible) {
						if (
							route.tier !== tier ||
							!agentTraits(route.executor).hostedMultiProvider ||
							!paceBlockedProviders.has(threadHostRouteProvider(route.model))
						)
							continue;
						const fallbackChoice = paceFallbackMenu
							? paceFallbackMenu.find(
									(choice) =>
										(choice.difficulty ?? routingTiers[startAt]) === tier &&
										choice.model === route.model &&
										runnerChoiceEffort(choice) ===
											runnerChoiceEffort({ ...route, model: choice.model }),
								)
							: undefined;
						if (!paceFallbackMenu || fallbackChoice)
							consider(route, false, true, fallbackChoice);
					}
					if (candidates.length || reduced.length) break;
				}
			}
			if (candidates.length || reduced.length) break;
		}
		if (!options?.retry) {
			preference = candidates.find(({ route, model }) =>
				modelPins.some(
					(pin) =>
						pin.executor === route.executor &&
						(model === pin.model || routeMatchesModel(route, pin.model)),
				),
			);
		}
	} else {
		for (const route of primary) consider(route, true);
		if (!candidates.length && spares.length && !stayOnTool)
			for (const route of spares) consider(route, false);
	}
	if (!candidates.length) candidates.push(...reduced);
	if (!candidates.length) {
		const message =
			`No eligible local executor for ${rule.name}` +
			(rejected.length ? ` (${rejected.join("; ")})` : "") +
			"; assignments and capability requirements retained";
		if (preflightPaused) throw new LocalExecutorPreflightError(message);
		throw capacityPaused
			? new LocalExecutorCapacityError(message)
			: new Error(message);
	}
	const preferCreditPace =
		!preference &&
		candidates.some(({ creditPace }) => creditPace?.ahead === true) &&
		candidates.some(({ creditPace }) => creditPace?.ahead === false);
	if (preferCreditPace)
		preference = candidates.find(
			({ creditPace }) => creditPace?.ahead === false,
		);
	const providers =
		tiered && !preference
			? [...new Set(candidates.flatMap(({ provider }) => provider ?? []))]
			: [];
	const balance =
		providers.length > 1
			? balanceTools(
					providers,
					Object.fromEntries(
						candidates.flatMap(({ provider, headroom }) =>
							provider && headroom !== undefined
								? [
										[
											provider,
											{
												source: "native",
												observedAt: now,
												remainingPercent: headroom,
											},
										],
									]
								: [],
						),
					),
					policy,
					options?.providerPicks ?? {},
					now,
					true,
					Object.fromEntries(
						candidates.flatMap(({ provider, recent }) =>
							provider && recent ? [[provider, recent]] : [],
						),
					),
				)
			: !preferCreditPace &&
				  !tiered &&
				  work.executor === "any-local" &&
				  !pins.length &&
				  !work.keepsTool
				? balanceTools(
						[
							...new Set(
								candidates.map((candidate) => candidate.route.executor),
							),
						],
						budgets,
						policy,
						options?.picks ?? {},
						now,
						false,
						Object.fromEntries(
							candidates.flatMap(({ route, recent }) =>
								recent ? [[route.executor, recent]] : [],
							),
						),
					)
				: undefined;
	const pick =
		preference ??
		(balance?.weighted
			? candidates.find(
					(candidate) =>
						(tiered
							? (candidate.provider ?? candidate.route.executor)
							: candidate.route.executor) === balance.executor,
				)!
			: candidates[0]!);
	const { route, skipped, model, headroom, pace, creditPace } = pick;
	const pacingReason =
		pick.reduced && pace
			? ` Selected a lower tier or effort because of weekly pace. ${describePace(pace)}.`
			: "";
	return {
		...route,
		tiered,
		...(configuredExecutor(policy, route.executor)
			? { effort: route.effort, permission: undefined }
			: executionSettings(route.executor, route)),
		/** Earlier tools in the rule that could not take it, and why. */
		skipped: tiered ? rejected : skipped,
		model,
		...(route.executor === "thread-host" ? { headroom: headroom ?? null } : {}),
		providerCapacity: pick.providerCapacity,
		pace,
		...(creditPace ? { creditPace } : {}),
		rule: rule.name,
		difficulty,
		balance,
		reason: `${route.tier ?? difficulty} task; ${preferCreditPace ? "Selected a route within its startup-credit pace." : preference ? "Work model preference available." : (balance?.reason ?? (tiered ? "Configured route selected." : "Assigned tool or model retained."))}${pacingReason}`,
		...(pick.paceFallbackChoice
			? { paceFallbackChoice: pick.paceFallbackChoice }
			: {}),
	};
}
export function isMissingNativeState(error: unknown) {
	return /(?:session|thread|rollout).*(?:not found|missing|does not exist|archived)|no (?:session|thread|rollout).*found/i.test(
		String(error),
	);
}
export async function resumeThenFresh<T>(
	resume: () => Promise<T>,
	fresh: () => Promise<T>,
): Promise<T> {
	try {
		return await resume();
	} catch (error) {
		if (!isMissingNativeState(error)) throw error;
		return fresh();
	}
}
