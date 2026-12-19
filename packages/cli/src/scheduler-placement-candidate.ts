import { ConfiguredLocalExecutorSchema } from "@tedix/api-contract/schemas/local-executor";
import {
	configuredExecutor,
	effortSchema,
	executionSettings,
	parseT3Model,
	type LocalExecutor,
	type RunnerCapability,
	type RunnerModelChoice,
	type RoutingPolicy,
	type RoutingTier,
} from "@tedix/api-contract/schemas/runner-routing";
import type { RouteAllowance } from "@tedix/api-contract/schemas/allowance-forecast";
import { t3ProviderKey } from "@tedix/api-contract/utils/routing-route";
import { routeAllowance } from "./allowance-forecast";
import { agentTraits } from "./agent-traits";
import type { RoutingWork } from "./lane-route-pool";
import type { ExecutorAvailability } from "./lane-routing";
import type { ProviderRecent } from "./lane-tool-load";
import {
	localModelGap,
	localModelServer,
	type LocalModelServers,
} from "./local-model-placement";
import { placementCapabilitiesFor } from "./scheduler-placement-capabilities";
import {
	allowanceForRouting,
	describePace,
	nearLimitFor,
	type WeeklyPace,
} from "./scheduler-pacing";
import {
	startupCreditKey,
	startupCreditPace,
} from "./scheduler-startup-credits";
import type {
	AttemptQuotaSample,
	BudgetSnapshot,
	ExecutorBudgets,
} from "./scheduler-budget";

type RoutingRule = RoutingPolicy["rules"][number];
type Route = RoutingRule["routes"][number];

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

interface CandidateContext {
	work: PlacementWork;
	policy: RoutingPolicy;
	rule: RoutingRule;
	available: Partial<Record<LocalExecutor, ExecutorAvailability>>;
	budgets: ExecutorBudgets;
	now: number;
	difficulty: RoutingTier;
	pins: readonly { executor: string; model: string }[];
	pinnedExecutors: readonly string[];
	modelChoice?: RunnerModelChoice;
	options?: CandidateOptions;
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

interface RejectedCandidate {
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

function routingProviderCapacity(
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

export function evaluatePlacementCandidate(
	route: Route,
	context: CandidateContext,
	lowerTier: boolean,
	paceFallbackChoice: RunnerModelChoice | undefined,
): RejectedCandidate | { candidate: PlacementCandidate; steppedDown: boolean } {
	const {
		work,
		policy,
		rule,
		available,
		budgets,
		now,
		difficulty,
		pins,
		pinnedExecutors,
		options,
	} = context;
	const modelChoice = lowerTier ? undefined : context.modelChoice;
	const traits = agentTraits(route.executor);
	if (work.excludedExecutors?.includes(route.executor)) {
		return {
			reason: `${route.executor}: reported the current capability blocker`,
		};
	}
	const pinned = pins.find((pin) => pin.executor === route.executor)?.model;
	// A pin to a model this route does not name runs on the pinned model.
	if (
		pinned &&
		(traits.hostedMultiProvider
			? Boolean(route.model)
			: traits.providerPrefixedModel) &&
		!routeMatchesModel(route, pinned)
	)
		route = { ...route, model: pinned };
	if (pins.length && pinned === undefined) {
		return {
			reason: `${route.executor}: Work ${work.id} pins its model to ${pinnedExecutors.join(", ")}`,
		};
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
		return { reason: `${route.executor}: no configured executor definition` };
	}
	const budget = budgets[route.executor];
	// The direct executor's flat near-limit requires a recent reading.
	const fresh =
		budget !== undefined && now - budget.observedAt <= policy.signalMaxAgeMs;
	const model =
		modelChoice?.model ??
		tier?.model ??
		(traits.hostedMultiProvider && route.model ? route.model : pinned) ??
		(traits.requiresPolicyWorkspaceModel
			? policy.tedi
			: traits.usesPolicyModelOverride
				? (policy.opencodeModel ??
					route.model ??
					rule.routes.find((r) => r.executor === route.executor)?.model)
				: (route.model ?? definition?.model ?? traits.defaultRoutingModel));
	const backoff = options?.routeBackoff?.(route.executor, model);
	if (backoff) {
		return { reason: backoff, capacityPaused: true };
	}
	const probe = available[route.executor];
	const modelFailure = probe?.modelFailures?.get(model);
	if (modelFailure) {
		return {
			reason: `${route.executor}: ${modelFailure}`,
			preflightPaused: true,
			requiresAssignedTool: true,
		};
	}
	// Another machine may serve this local model; this one leaves it there.
	const local = localModelServer(route.executor, model, options?.localModels);
	const localGap = local && localModelGap(local);
	if (localGap) {
		return { reason: localGap, capacityPaused: true };
	}
	if (!probe?.available) {
		return {
			reason: `${route.executor}: ${probe?.reason ?? "unavailable"}`,
			capacityPaused: probe?.transient,
			preflightPaused: probe?.preflightFailed,
			requiresAssignedTool: true,
		};
	}
	if ((budget?.backoffUntil ?? 0) > now) {
		return {
			reason: `${route.executor}: ${budget?.backoffKind === "preparation" ? "native setup" : budget?.backoffKind === "auth" ? "provider sign-in" : "budget"} backoff until ${new Date(budget!.backoffUntil!).toISOString()}`,
			capacityPaused: true,
		};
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
		(!traits.planLimits?.backupCredits ||
			policy.nearLimitPercentByExecutor?.[route.executor] !== undefined) &&
		fresh
			? executorAllowance.nearLimitLeft
			: undefined;
	if (
		nearLimitLeft !== undefined &&
		nearLimitLeft <= nearLimitFor(policy, route.executor)
	) {
		return {
			reason:
				`${route.executor}: ${nearLimitLeft}% remaining is at or below the ${nearLimitFor(policy, route.executor)}% near-limit` +
				(budget?.resetAt !== undefined
					? ` until ${new Date(budget.resetAt).toISOString()}`
					: ""),
			capacityPaused: true,
		};
	}
	// T3 providers are paced below, from their own quota.
	let pace = executorAllowance.pace;
	const capabilityCheck = placementCapabilitiesFor(
		work,
		route,
		probe,
		paceFallbackChoice ?? modelChoice ?? tier,
	);
	if (capabilityCheck.reason !== undefined)
		return { reason: capabilityCheck.reason };
	let headroom: number | undefined;
	let providerId: string | undefined;
	let providerName =
		definition?.provider ??
		traits.provider ??
		(traits.providerFromModelPrefix && model?.includes("/")
			? model.split("/", 1)[0]
			: undefined);
	let quota = fresh && (budget?.resetAt ?? Infinity) > now ? budget : undefined;
	let allowanceLeft = quota?.remainingPercent;
	let backoffUntil = budget?.backoffUntil ?? 0;
	let paceId: string = route.executor;
	let t3Model: string | undefined;
	if (traits.hostedMultiProvider) {
		if (work.requiresRepository === false) {
			return { reason: "t3: needs a registered Git project" };
		}
		let selected: ReturnType<typeof parseT3Model>;
		try {
			selected = parseT3Model(model);
		} catch (error) {
			return { reason: String(error), requiresAssignedTool: true };
		}
		if (
			pinned &&
			pinned !== selected.model &&
			pinned !== `${selected.provider}/${selected.model}`
		) {
			return {
				reason: `t3: Work requires model ${pinned}`,
				requiresAssignedTool: true,
			};
		}
		// Inside one instance, each model namespace is its own provider
		// with its own backoff and failure record ("opencode/azure").
		const providerKey = t3ProviderKey(selected.provider, selected.model);
		providerId = providerKey;
		paceId = selected.provider;
		t3Model = selected.model;
		const provider = probe.t3?.providers.find(
			(row) => row.id === selected.provider,
		);
		if (!provider?.available) {
			return {
				reason: `t3/${selected.provider}: provider is unavailable`,
				capacityPaused: true,
			};
		}
		// An instance-wide backoff (sign-in, setup) holds every provider in it;
		// a missing account permission holds only its own model route.
		const backoff = [
			budget?.providerBackoffs?.[providerKey],
			budget?.providerBackoffs?.[`${selected.provider}/${selected.model}`],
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
			return {
				reason: `t3/${providerKey}: ${backoff?.backoffKind === "auth" ? "provider sign-in" : backoff?.backoffKind === "preparation" ? "native setup" : "budget"} backoff until ${new Date(backoffUntil).toISOString()}`,
				capacityPaused: true,
			};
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
			return {
				reason: `t3/${selected.provider}: ${headroom === 0 ? 0 : nearLimitLeft}% remaining is at or below the near-limit`,
				capacityPaused: true,
			};
		}
	}
	const recent = providerName
		? options?.providerRecent?.(route.executor, providerName)
		: undefined;
	if (allowanceLeft === undefined)
		backoffUntil = Math.max(backoffUntil, recent?.fastFailureBackoffUntil ?? 0);
	if (backoffUntil > now) {
		return {
			reason: `${route.executor}/${providerName}: repeated fast failures; backoff until ${new Date(backoffUntil).toISOString()}`,
			capacityPaused: true,
		};
	}
	const creditKey = startupCreditKey(route.executor, model);
	const credit = creditKey ? policy.startupCredits?.[creditKey] : undefined;
	const legacyCreditKey = providerId?.includes("/")
		? `${route.executor}/${providerId.split("/", 1)[0]}`
		: undefined;
	if (!credit && legacyCreditKey && policy.startupCredits?.[legacyCreditKey]) {
		return {
			reason: `${legacyCreditKey}: replace the shared startup-credit entry with provider-specific entries such as ${creditKey}`,
			capacityPaused: true,
		};
	}
	const creditPace =
		credit && creditKey
			? startupCreditPace(
					credit,
					options?.creditDailySpendUsd?.get(creditKey),
					now,
				)
			: undefined;
	if (creditPace?.exhausted) {
		return {
			reason: `${creditKey}: startup credits ${creditPace.expiresAt <= now ? "expired" : "are exhausted"}`,
			capacityPaused: true,
		};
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
						effortOrder.indexOf(String(option.options?.[key])) === current - 1,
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
				traits.supportsReasoningEffort &&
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
			const paceBlockedProvider =
				!pace.floorReached && (pace.canReduce || pace.attemptExceedsReserve)
					? providerId
					: undefined;
			const reason = pace.floorReached
				? "at the weekly allowance floor"
				: pace.attemptExceedsReserve
					? "estimated Attempt use exceeds weekly headroom"
					: pace.ahead
						? "ahead of weekly pace"
						: "forecast to hit the weekly floor before reset";
			return {
				reason: `${providerId ? `t3/${providerId}` : route.executor}: ${reason}; ${describePace(pace)}`,
				capacityPaused: true,
				paceBlockedProvider,
			};
		}
	}
	return {
		steppedDown,
		candidate: {
			route,
			placementCapabilities: capabilityCheck.capabilities,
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
						routeAllowance(
							policy,
							paceId,
							traits.hostedMultiProvider ? quota : budget,
							now,
							route.executor,
							traits.hostedMultiProvider ? t3Model : model,
							creditPace,
							credit,
							options?.attemptSamples?.(route.executor, model),
						),
					)
				: undefined,
			recent,
			reduced: steppedDown || lowerTier,
			paceFallbackChoice,
			model,
		},
	};
}
