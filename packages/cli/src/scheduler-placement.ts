import {
	capabilityKeys,
	findMissingCapability,
} from "@tedix/api-contract/utils/capability-match";
import { linkedDesktopCapability } from "@tedix/api-contract/schemas/work-agent-runs";
import {
	vendorModelName,
	t3ProviderKey,
} from "@tedix/api-contract/utils/routing-route";
import {
	ConfiguredLocalExecutorSchema,
	LocalExecutorSchema as executorSchema,
} from "@tedix/api-contract/schemas/local-executor";
import {
	configuredExecutor,
	executionSettings,
	effortSchema,
	parseT3Model,
	runnerCapabilitySchema,
	runnerChoiceEffort,
	type LocalExecutor,
	type RunnerCapability,
	type RunnerModelChoice,
	type RoutingPolicy,
	type RoutingTier,
} from "@tedix/api-contract/schemas/runner-routing";
import { taskDifficulty } from "@tedix/api-contract/utils/runner-task-difficulty";
import type { RouteAllowance } from "@tedix/api-contract/schemas/allowance-forecast";
import { agentCapabilities } from "./agent-adapters";
import { routeAllowance } from "./allowance-forecast";
import { agentTraits } from "./agent-traits";
import { LANE_PROMPT_CONTEXT_TOKENS } from "./local-model-servers";
import type { ProviderRecent } from "./lane-tool-load";
import {
	balanceTools,
	LocalExecutorCapacityError,
	LocalExecutorPreflightError,
	type ExecutorAvailability,
} from "./lane-routing";
import {
	nextRoutingTier,
	routePool,
	routingTiers,
	ruleFor,
	t3RouteProvider,
	type RoutingWork,
} from "./lane-route-pool";
import {
	allowanceForRouting,
	describePace,
	nearLimitFor,
	startupCreditKey,
	startupCreditPace,
	type AttemptQuotaSample,
	type BudgetSnapshot,
	type ExecutorBudgets,
	type WeeklyPace,
} from "./scheduler-pacing";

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
		/** Context in tokens, by model id, where the server reported it: the loaded context, or the most an unloaded model can load with. */
		contexts?: ReadonlyMap<string, number>;
	}
>;

/**
 * A hosted OpenCode model ("opencode/lmstudio/qwen3") and a direct OpenCode
 * model ("lmstudio/qwen3") both name the server as their namespace.
 */
function localModelServer(
	executor: string,
	model: string | undefined,
	servers: LocalModelServers | undefined,
) {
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
	return server && { key, server, id: rest.slice(slash + 1) };
}

function localModelGap({
	key,
	server,
	id,
}: NonNullable<ReturnType<typeof localModelServer>>): string | undefined {
	if (!server.enabled)
		return `${key}: this local model server is switched off for the organization`;
	if (!server.models.includes(id))
		return `${key}: ${id} is not running on this machine`;
	const context = server.contexts?.get(id);
	return context !== undefined && context < LANE_PROMPT_CONTEXT_TOKENS
		? `${key}/${id}: its context of ${context.toLocaleString("en-US")} tokens is too small for the lane prompt (needs ${LANE_PROMPT_CONTEXT_TOKENS.toLocaleString("en-US")}); load it with a larger context or use a larger model`
		: undefined;
}

export function offersLocalModel(
	executor: string,
	model: string | undefined,
	servers: LocalModelServers,
): boolean {
	const local = localModelServer(executor, model, servers);
	return local !== undefined && !localModelGap(local);
}

/**
 * The T3 route for a pin naming a local model server's model, with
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
		/** An independent Check prefers another harness among runnable routes. */
		preferDifferentExecutor?: string;
		/** A route on one of these servers runs only where it serves the model. */
		localModels?: LocalModelServers;
		routeBackoff?: (
			executor: LocalExecutor,
			model: string | undefined,
		) => string | undefined;
	},
) {
	const rule =
		options?.offer === "all"
			? routePool(work, policy, now)
			: ruleFor(work, policy, now);
	const difficulty = taskDifficulty(work);
	const executorKind = work.required?.executor ?? work.executor;
	const assignedTraits = agentTraits(executorKind);
	const configuredTiers = rule.routes.some((route) => route.tier);
	const tiered =
		configuredTiers &&
		(assignedTraits.hostedMultiProvider || executorKind === "any-local");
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
			pin.executor === executorKind && assignedTraits.hostedMultiProvider
				? pinnedLocalModel(pin.model, options?.localModels)
				: undefined;
		if (model && !assigned.some((route) => routeMatchesModel(route, pin.model)))
			assigned.push({ executor: executorSchema.parse(executorKind), model });
	}
	// A T3 model pin names the exact model its session must report, whatever
	// harness serves it (for example opencode/lmstudio/...). No configured route
	// for it still routes to it; admission refuses any other model.
	if (
		work.required &&
		work.required.executor === executorKind &&
		assignedTraits.hostedMultiProvider &&
		!assigned.some((route) => routeMatchesModel(route, work.required!.model))
	)
		try {
			parseT3Model(work.required.model);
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
			: assignedTraits.hostedMultiProvider && assigned.length
				? assigned
				: [
						assigned[0] ??
							fallback ?? { executor: executorSchema.parse(executorKind) },
					];
	if (work.required && assignedTraits.hostedMultiProvider) {
		const exactRoutes = primary.filter((route) =>
			routeMatchesModel(route, work.required!.model),
		);
		if (exactRoutes.length) primary = exactRoutes;
	}
	if (primary.length === 0)
		throw new Error(
			`No routes configured for ${rule.name}; set an organization runner policy or pass --placement-config for a machine override`,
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
				assignedTraits.hostedMultiProvider &&
				route.model?.split("/", 1)[0] === modelChoice.model.split("/", 1)[0],
		);
	if (modelChoice && primary[0] && !tiered) {
		const base = chosenRoute || primary[0];
		const exact = assigned.find(
			(route) =>
				route.model === modelChoice.model &&
				runnerChoiceEffort(route) === runnerChoiceEffort(modelChoice),
		);
		const { reasoningEffort, effort, ...otherOptions } =
			chosenRoute?.options ?? {};
		const options = { ...otherOptions, ...modelChoice.options };
		primary = [
			{
				...base,
				capabilities:
					exact?.capabilities ?? (base.model ? undefined : base.capabilities),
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
		placementCapabilities: RunnerCapability[];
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
		const traits = agentTraits(route.executor);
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
			(traits.hostedMultiProvider
				? Boolean(route.model)
				: traits.providerPrefixedModel) &&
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
			capacityPaused = true;
			rejected.push(backoff);
			return;
		}
		const probe = available[route.executor];
		const modelFailure = probe?.modelFailures?.get(model);
		if (modelFailure) {
			preflightPaused = true;
			if (isPrimary) stayOnTool = true;
			rejected.push(`${route.executor}: ${modelFailure}`);
			return;
		}
		// Another machine may serve this local model; this one leaves it there.
		const local = localModelServer(route.executor, model, options?.localModels);
		const localGap = local && localModelGap(local);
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
			(!traits.planLimits?.backupCredits ||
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
		// T3 providers are paced below, from their own quota.
		let pace = executorAllowance.pace;
		const capabilities = new Set([
			...(route.capabilities ?? []),
			...((paceFallbackChoice ?? modelChoice ?? tier)?.capabilities ?? []),
		]);
		const adapter = agentCapabilities(route.executor);
		if (adapter) {
			if (adapter.resume !== "none" && !traits.skipsInterruptedWorkResume)
				capabilities.add("resume");
			else capabilities.delete("resume");
			if (adapter.interrupt) capabilities.add("interrupt");
			else capabilities.delete("interrupt");
		}
		if (work.machine) capabilities.add(`machine:${work.machine}`);
		if (
			work.linkedDesktopId &&
			!traits.remoteTurn &&
			!traits.hostedMultiProvider &&
			adapter
		)
			capabilities.add(linkedDesktopCapability(work.linkedDesktopId));
		if (traits.hostedMultiProvider && probe.t3) {
			capabilities.add(`t3-environment:${probe.t3.environmentId}`);
			if (probe.t3.capabilities.includes("browser-use"))
				capabilities.add("browser");
			else {
				capabilities.delete("browser-use");
				capabilities.delete("browser");
			}
		}
		if (capabilities.has("browser-use")) capabilities.add("browser");
		if (
			work.requiresBrowser &&
			!capabilities.has("browser") &&
			!capabilities.has("computer-use")
		) {
			rejected.push(
				`${route.executor}: has no browser or computer use capability`,
			);
			return;
		}
		const missing = work.capabilities?.find((need) => !capabilities.has(need));
		if (missing) {
			rejected.push(`${route.executor}: lacks required capability ${missing}`);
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
		let paceId: string = route.executor;
		let t3Model: string | undefined;
		if (traits.hostedMultiProvider) {
			if (work.requiresRepository === false) {
				rejected.push("t3: needs a registered Git project");
				return;
			}
			let selected: ReturnType<typeof parseT3Model>;
			try {
				selected = parseT3Model(model);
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
				rejected.push(`t3: Work requires model ${pinned}`);
				return;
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
				capacityPaused = true;
				rejected.push(`t3/${selected.provider}: provider is unavailable`);
				return;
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
				capacityPaused = true;
				rejected.push(
					`t3/${providerKey}: ${backoff?.backoffKind === "auth" ? "provider sign-in" : backoff?.backoffKind === "preparation" ? "native setup" : "budget"} backoff until ${new Date(backoffUntil).toISOString()}`,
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
					`t3/${selected.provider}: ${headroom === 0 ? 0 : nearLimitLeft}% remaining is at or below the near-limit`,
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
					`${providerId ? `t3/${providerId}` : route.executor}: ${reason}; ${describePace(pace)}`,
				);
				return;
			}
		}
		(steppedDown ? reduced : candidates).push({
			route,
			placementCapabilities: runnerCapabilitySchema.options.filter((name) =>
				capabilities.has(name),
			),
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
			const key = t3RouteProvider(route.model);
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
						runnerChoiceEffort(route) === runnerChoiceEffort(modelChoice),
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
							!paceBlockedProviders.has(t3RouteProvider(route.model))
						)
							continue;
						const fallbackChoice = paceFallbackMenu
							? paceFallbackMenu.find(
									(choice) =>
										(choice.difficulty ?? routingTiers[startAt]) === tier &&
										choice.model === route.model &&
										runnerChoiceEffort(choice) === runnerChoiceEffort(route),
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
	if (
		!preference &&
		executorKind === "any-local" &&
		options?.preferDifferentExecutor
	) {
		const different = candidates.filter(
			({ route }) => route.executor !== options.preferDifferentExecutor,
		);
		if (different.length) candidates.splice(0, candidates.length, ...different);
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
		placementCapabilities: pick.placementCapabilities,
		tiered,
		...(configuredExecutor(policy, route.executor)
			? { effort: route.effort, permission: undefined }
			: executionSettings(route.executor, route)),
		/** Earlier tools in the rule that could not take it, and why. */
		skipped: tiered ? rejected : skipped,
		model,
		...(agentTraits(route.executor).hostedMultiProvider
			? { headroom: headroom ?? null }
			: {}),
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
