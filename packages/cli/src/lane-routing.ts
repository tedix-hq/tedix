import * as z from "zod";
import { readFileSync } from "node:fs";
import type { T3Status } from "./t3";
import type { ProviderRecent } from "./lane-tool-load";
import type { BudgetSnapshot } from "./scheduler-pacing";
import { agentTraits } from "./agent-traits";
import { credentialExpired } from "./agent-failure";
import type {
	BuiltInLocalExecutorSchema,
	ConfiguredLocalExecutorSchema,
} from "@tedix/api-contract/schemas/local-executor";
import {
	configuredExecutor,
	localExecutors,
	routingPolicySchema,
	type LocalExecutor,
	type RoutingPolicy,
} from "@tedix/api-contract/schemas/runner-routing";

export { localExecutors };
export type { LocalExecutor, RoutingPolicy };

export const builtInExecutors = {
	codex: { name: "Codex", command: "codex" },
	"claude-code": { name: "Claude Code", command: "claude" },
	cursor: { name: "Cursor", command: "agent" },
	antigravity: { name: "Antigravity", command: "agy" },
	opencode: { name: "OpenCode", command: "opencode" },
	devin: { name: "Devin", command: "devin" },
	t3: { name: "T3", command: undefined },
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
export function loadRoutingPolicy(path: string): {
	raw: string;
	policy: RoutingPolicy;
} {
	try {
		const raw = readFileSync(path, "utf8");
		return { raw, policy: parseRoutingPolicy(raw) };
	} catch (error) {
		const issue = error instanceof z.ZodError ? error.issues[0] : undefined;
		const location = issue?.path.length ? `${issue.path.join(".")}: ` : "";
		const detail =
			issue?.message ??
			(error instanceof Error ? error.message : String(error));
		const message = `Routing file ${path} is not valid: ${location}${detail}`;
		throw new Error(message.replace(/[\r\n\u2028\u2029]+/g, " "), {
			cause: error,
		});
	}
}

export function readRoutingPolicy(path?: string): RoutingPolicy {
	return path
		? loadRoutingPolicy(path).policy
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
	// Pacing applies to the agents and t3 providers the rules use.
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
			`Weekly allowance reserves: ${reserves.map(([id, percent]) => `${executorName(id, policy)} ${percent}%`).join(", ")}. A reserve you set is a minimum. Other reserved allowance can be released before reset. A provider burning its allowance too quickly may get less work.`,
		);
	if (
		Object.values(policy.budgetFiles).some((files) => (files?.length ?? 0) > 0)
	)
		lines.push(
			`An agent counts as out of budget at ${policy.nearLimitPercent}% or less of its allowance left.`,
		);
	return lines;
}

/** Weekly allowances kept in reserve unless the policy sets its own share. */
export const defaultPaceReservePercent: Readonly<Record<string, number>> = {
	codex: 15,
	"claude-code": 15,
	claudeAgent: 15,
};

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
			(credentialExpired.test(message) &&
				!/^\s*TEDIX_LANE_RESULT\b/m.test(message)) ||
			/provider[._\- ]?auth(?!or)|\b401\b[^\n]{0,160}\b(?:unauthorized|authentication)|\binvalid_(?:grant|rapt)\b|\breauth/i.test(
				message,
			))
	);
}

export const PROVIDER_ROUTE_FAILURE_NOTE =
	"OpenCode model route unavailable (provider.no-route)";

export const PROVIDER_PERMISSION_FAILURE_NOTE =
	"Model provider account is missing a permission (provider.setup)";

/**
 * The cloud permission the provider account lacks. Bedrock reports a model
 * it cannot subscribe to as "... is not authorized to perform:
 * aws-marketplace:Subscribe ...", which OpenCode labels provider.auth.
 */
export function missingProviderPermission(message: string | undefined) {
	return message?.match(
		/\bnot authorized to perform:?\s+([a-z][\w-]*:[\w*-]+)/i,
	)?.[1];
}

/** A plain note naming the missing permission; the model itself is fine. */
export function providerPermissionFailureNote(permission: string) {
	return `${PROVIDER_PERMISSION_FAILURE_NOTE}: grant ${permission} to the provider account this runner uses. This is provider setup, not a model failure, and other models on the same provider keep running.`;
}

/** Call only on provider error events or the lane's failure marker. */
export function openCodeProviderFailureNote(
	message: string | undefined,
): string | undefined {
	const permission =
		missingProviderPermission(message) ??
		(message?.includes(PROVIDER_PERMISSION_FAILURE_NOTE)
			? message.match(/: grant (\S+) to the provider account/)?.[1]
			: undefined);
	if (permission) return providerPermissionFailureNote(permission);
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
	t3?: T3Status;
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
