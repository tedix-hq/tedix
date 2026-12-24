import { vendorModelName } from "@tedix/api-contract/utils/routing-route";
import { LocalExecutorSchema as executorSchema } from "@tedix/api-contract/schemas/local-executor";
import {
	configuredExecutor,
	executionSettings,
	parseT3Model,
	runnerChoiceEffort,
	type LocalExecutor,
	type RunnerModelChoice,
	type RoutingPolicy,
	type RoutingTier,
} from "@tedix/api-contract/schemas/runner-routing";
import { taskDifficulty } from "@tedix/api-contract/utils/runner-task-difficulty";
import { agentTraits } from "./agent-traits";
import { pinnedLocalModel } from "./local-model-placement";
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
} from "./lane-route-pool";
import { evaluatePlacementCandidate } from "./scheduler-placement-candidate";
import {
	routeMatchesModel,
	type CandidateOptions,
	type PlacementCandidate,
	type PlacementWork,
} from "./scheduler-placement-capacity";
import { describePace } from "./scheduler-pacing";
import type { ExecutorBudgets } from "./scheduler-budget";

export function routeLocalWork(
	work: PlacementWork,
	policy: RoutingPolicy,
	available: Partial<Record<LocalExecutor, ExecutorAvailability>>,
	budgets: ExecutorBudgets,
	now = Date.now(),
	options?: CandidateOptions & {
		modelChoice?: RunnerModelChoice;
		paceFallbackMenu?: readonly RunnerModelChoice[];
		picks?: Partial<Record<LocalExecutor, number>>;
		providerPicks?: Record<string, number>;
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
	const boundary = rule.routes[0]?.permission?.boundary;
	if (boundary && executorKind !== "any-local" && !assigned.length)
		throw new Error(
			`${executorKind} has no configured route for the ${boundary} boundary in ${rule.name}`,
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
	const candidates: (PlacementCandidate & { skipped: string[] })[] = [];
	const reduced: typeof candidates = [];
	const paceBlockedProviders = new Set<string>();
	const context = {
		work,
		policy,
		rule,
		available,
		budgets,
		now,
		difficulty,
		pins,
		pinnedExecutors,
		modelChoice,
		options,
	};
	const consider = (
		route: (typeof primary)[number],
		isPrimary: boolean,
		lowerTier = false,
		paceFallbackChoice?: RunnerModelChoice,
	) => {
		const result = evaluatePlacementCandidate(
			route,
			context,
			lowerTier,
			paceFallbackChoice,
		);
		if ("reason" in result) {
			if (result.capacityPaused) capacityPaused = true;
			if (result.preflightPaused) preflightPaused = true;
			if (isPrimary && result.requiresAssignedTool) stayOnTool = true;
			if (result.paceBlockedProvider)
				paceBlockedProviders.add(result.paceBlockedProvider);
			rejected.push(result.reason);
			return;
		}
		(result.steppedDown ? reduced : candidates).push({
			...result.candidate,
			skipped: [...rejected],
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
