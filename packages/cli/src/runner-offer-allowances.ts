import type { ReportedProviderStatus } from "@tedix/api-contract/schemas/dispatcher-health";
import { agentTraits } from "./agent-traits";
import { recordDispatcherProviders } from "./dispatcher-health-record";
import { runnerPlanUsage } from "./lane-budget";
import {
	executorName,
	policyExecutors,
	type ExecutorAvailability,
	type LocalExecutor,
	type RoutingPolicy,
} from "./lane-routing";
import { readToolLoad, type ProviderRecent } from "./lane-tool-load";
import type { BudgetSnapshot, ExecutorBudgets } from "./scheduler-budget";
import { freshWeeklySubscriptionUse, weeklyPace } from "./scheduler-pacing";

function reportBackoff(budget?: BudgetSnapshot, failures?: ProviderRecent) {
	const fast =
		(failures?.fastFailureBackoffUntil ?? 0) > (budget?.backoffUntil ?? 0);
	const end = fast ? failures?.fastFailureBackoffUntil : budget?.backoffUntil;
	const start = fast
		? failures?.fastFailureBackoffStartedAt
		: budget?.backoffStartedAt;
	return {
		backoffUntil: end ? new Date(end).toISOString() : null,
		backoffStartedAt: start ? new Date(start).toISOString() : undefined,
		backoffKind: end
			? fast
				? ("fast-failures" as const)
				: (budget?.backoffKind ?? ("budget" as const))
			: null,
	};
}

function reportSubscriptionUse(use: BudgetSnapshot["subscriptionUse"]) {
	return (
		use && {
			interactivePercent: use.interactivePercent,
			runnerPercent: use.runnerPercent,
		}
	);
}

function reportPace(pace: ReturnType<typeof weeklyPace>, now: number) {
	return pace
		? {
				ahead: pace.ahead || pace.forecastAhead || pace.floorReached,
				usedPercent: Math.min(100, Math.max(0, pace.usedPercent)),
				allowedPercent: pace.allowedPercent,
				reservePercent: pace.reservePercent,
				subscriptionUse: reportSubscriptionUse(pace.subscriptionUse),
				burnPercentPerHour: pace.burnPercentPerHour,
				floorAt:
					pace.forecastAhead && pace.hoursToFloor !== undefined
						? new Date(now + pace.hoursToFloor * 3_600_000).toISOString()
						: undefined,
				resetsAt: new Date(pace.resetAt).toISOString(),
			}
		: null;
}

export function recordProviderAllowances(
	{
		directory,
		policy,
		availability,
		budgets,
	}: {
		directory: string;
		policy: RoutingPolicy;
		availability: Record<LocalExecutor, ExecutorAvailability>;
		budgets: ExecutorBudgets;
	},
	localModelServers: ReportedProviderStatus[],
) {
	const now = Date.now();
	const executors = policyExecutors(policy);
	const recent = readToolLoad(directory, now, true, executors);
	const host = executors.find(
		(executor) => agentTraits(executor).hostedMultiProvider,
	);
	const backoffs = host ? budgets[host]?.providerBackoffs : undefined;
	const hosted = host ? (availability[host]?.t3?.providers ?? []) : [];
	const direct = executors.flatMap((executor) => {
		const available = availability[executor];
		if (!available || executor === host) return [];
		const id = agentTraits(executor).planLimits?.driver ?? executor;
		const budget = budgets[executor];
		const pace = weeklyPace(policy, executor, budget, now);
		const quota = runnerPlanUsage(budget);
		const window = quota?.windows
			.filter(
				(window) =>
					window.usedPercent !== undefined &&
					(!window.resetAt || window.resetAt > now),
			)
			.sort((a, b) => b.usedPercent! - a.usedPercent!)[0];
		const failures = Object.values(
			recent[executor]?.providerRecent ?? {},
		).reduce(
			(total, sample) => ({
				attempts: total.attempts + sample.attempts,
				fastFailures: total.fastFailures + sample.fastFailures,
			}),
			{ attempts: 0, fastFailures: 0 },
		);
		return [
			{
				id,
				executor,
				name: executorName(executor, policy),
				connected: available.available,
				allowanceLeftPercent: window
					? 100 - window.usedPercent!
					: pace
						? 100 - pace.usedPercent
						: null,
				resetsAt: window?.resetAt
					? new Date(window.resetAt).toISOString()
					: !window && pace
						? new Date(pace.resetAt).toISOString()
						: null,
				...reportBackoff(budget),
				recentFailures: failures,
				subscriptionUse: reportSubscriptionUse(
					freshWeeklySubscriptionUse(budget, now),
				),
				pace: reportPace(pace, now),
			},
		];
	});
	recordDispatcherProviders(directory, [
		...hosted.map((provider) => {
			const quota = provider.quota?.("");
			const window = (quota?.windows ?? [])
				.filter(
					(window) =>
						typeof window.usedPercent === "number" &&
						(!window.resetAt || window.resetAt > now),
				)
				.sort((a, b) => b.usedPercent! - a.usedPercent!)[0];
			const failures = host
				? recent[host]?.providerRecent?.[provider.id]
				: undefined;
			const pace = weeklyPace(policy, provider.id, quota, now, host);
			return {
				id: provider.id,
				executor: host,
				name: provider.name ?? provider.id,
				connected: provider.available,
				planUsage: runnerPlanUsage(provider.planQuota?.()),
				...(provider.status ? { status: provider.status } : {}),
				...(provider.version ? { version: provider.version } : {}),
				...(provider.account ? { account: provider.account } : {}),
				...(provider.versionIssue
					? { versionIssue: provider.versionIssue }
					: {}),
				...(provider.recommendedVersion
					? { recommendedVersion: provider.recommendedVersion }
					: {}),
				allowanceLeftPercent: window
					? Math.max(0, Math.min(100, 100 - window.usedPercent!))
					: null,
				resetsAt: window?.resetAt
					? new Date(window.resetAt).toISOString()
					: null,
				...reportBackoff(backoffs?.[provider.id], failures),
				recentFailures: failures ?? { attempts: 0, fastFailures: 0 },
				subscriptionUse: reportSubscriptionUse(
					freshWeeklySubscriptionUse(quota, now),
				),
				pace: reportPace(pace, now),
				...(provider.models ? { models: provider.models } : {}),
			};
		}),
		...direct,
		...localModelServers,
	]);
}
