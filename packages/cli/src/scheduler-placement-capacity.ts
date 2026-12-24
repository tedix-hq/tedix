import type { RouteAllowance } from "@tedix/api-contract/schemas/allowance-forecast";
import {
	parseT3Model,
	type LocalExecutor,
	type RunnerCapability,
	type RunnerModelChoice,
	type RoutingPolicy,
} from "@tedix/api-contract/schemas/runner-routing";
import { agentTraits } from "./agent-traits";
import type { RoutingWork } from "./lane-route-pool";
import type { ProviderRecent } from "./lane-tool-load";
import type { LocalModelServers } from "./local-model-placement";
import type { AttemptQuotaSample, BudgetSnapshot } from "./scheduler-budget";
import type { WeeklyPace } from "./scheduler-pacing";
import type { startupCreditPace } from "./scheduler-startup-credits";

export type Route = RoutingPolicy["rules"][number]["routes"][number];

export type PlacementWork = RoutingWork & {
	executor: string;
	/** Work item id for model pins. */
	id?: string;
	/**
	 * The exact executor+model the Work's dispatch plan requires. A
	 * declared requirement wins over the assigned executor and any local
	 * workModels pin; the server refuses a session on anything else.
	 */
	required?: { executor: string; model: string };
};

export interface CandidateOptions {
	attemptSamples?: (
		executor: string,
		model: string | undefined,
	) => readonly AttemptQuotaSample[];
	creditDailySpendUsd?: ReadonlyMap<string, number>;
	providerRecent?: (
		executor: LocalExecutor,
		provider: string,
	) => ProviderRecent | undefined;
	/** A route on one of these servers runs only where it serves the model. */
	localModels?: LocalModelServers;
	routeBackoff?: (
		executor: LocalExecutor,
		model: string | undefined,
	) => string | undefined;
}

export interface PlacementCandidate {
	route: Route;
	placementCapabilities: RunnerCapability[];
	model: string | undefined;
	headroom?: number;
	provider?: string;
	providerCapacity?: ReturnType<typeof routingProviderCapacity>;
	recent?: ProviderRecent;
	pace?: WeeklyPace;
	creditPace?: ReturnType<typeof startupCreditPace>;
	reduced?: boolean;
	paceFallbackChoice?: RunnerModelChoice;
}

export interface RejectedCandidate {
	reason: string;
	capacityPaused?: boolean;
	preflightPaused?: boolean;
	requiresAssignedTool?: boolean;
	paceBlockedProvider?: string;
}

export function routeMatchesModel(route: Route, model: string) {
	return (
		route.model === model ||
		(agentTraits(route.executor).hostedMultiProvider &&
			route.model &&
			parseT3Model(route.model).model === model)
	);
}

export function routingProviderCapacity(
	provider: string,
	allowance: number | undefined,
	quota: BudgetSnapshot | undefined,
	backoffUntil: number,
	recent: ProviderRecent | undefined,
	now: number,
	routeAllowance?: RouteAllowance,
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
		...(routeAllowance ? { allowance: routeAllowance } : {}),
	};
}
