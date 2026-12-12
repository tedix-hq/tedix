import {
	currentExecutorName,
	mapRunnerExecutorNames,
} from "@tedix/api-contract/utils/legacy-executor-name";
import type {
	DispatcherHealthReport,
	ReportedProviderModel,
	ReportedProviderStatus,
} from "@tedix/api-contract/schemas/dispatcher-health";
import type { ModelProviderId } from "@tedix/api-contract/schemas/model-catalog";
import type { ModelCatalogModel } from "@tedix/api-contract/schemas/model-catalog-projection";
import {
	laneDispatchModelRequirement,
	type WorkItem,
} from "@tedix/api-contract/schemas/work-items";
import {
	type ApiKeyVendor,
	type LocalExecutor,
	type OrganizationRunnerPolicy,
	type RoutingTier,
	type RunnerModelChoice,
	type RunnerProvider,
	type RunnerProviderApiKey,
	type RunnerProviderKind,
	type RunnerProviderModel,
	type RunnerProviders,
	organizationRunnerPolicySchema,
	runnerChoiceEffort,
} from "@tedix/api-contract/schemas/runner-policy";
import {
	effectiveProviders,
	gatewayForModelRef,
	orderedProviders,
	providerKeyFor,
	routeProvider,
} from "@tedix/api-contract/utils/runner-providers";
import { stableStringify } from "@tedix/api-contract/utils/stable-json";

export const ROUTING_TIERS: readonly RoutingTier[] = [
	"mechanical",
	"general",
	"hard",
] as const;

export const TIER_LABELS: Record<RoutingTier, string> = {
	mechanical: "Mechanical",
	general: "General",
	hard: "Hard",
};

export const TIER_DESCRIPTIONS: Record<RoutingTier, string> = {
	mechanical: "Small edits, formatting, docs, and routine fixes",
	general: "Everyday feature work and standard bug fixes",
	hard: "Large, high-risk, security, or multi-file architecture work",
};

export type EffortLevel = NonNullable<RunnerModelChoice["effort"]>;

export interface ProviderDescriptor {
	id: string;
	name: string;
	kind: "t3" | "direct";
	directExecutor?: LocalExecutor;
	effortOptionKey?: "reasoningEffort" | "effort";
	supportedEfforts: readonly EffortLevel[];
	defaultBilling: string;
}

/** A provider as the policy describes it; an unlisted id gets plain defaults. */
export function providerDescriptor(
	providers: RunnerProviders,
	id: string,
): ProviderDescriptor {
	const listed = providers[id];
	if (listed)
		return {
			id,
			name: listed.name,
			kind: listed.executor === "tedi" ? "direct" : "t3",
			directExecutor: listed.executor,
			effortOptionKey: listed.effortOption,
			supportedEfforts: listed.efforts,
			defaultBilling: listed.billing,
		};
	return {
		id,
		name: formatProviderName(id),
		kind: id === "tedi" ? "direct" : "t3",
		supportedEfforts: ["low", "medium", "high"],
		defaultBilling: "Configured provider",
	};
}

/** The provider's name from the policy, else a readable form of its id. */
export function formatProviderName(
	id: string,
	providers?: RunnerProviders,
): string {
	const listed = providers?.[id]?.name;
	if (listed) return listed;
	if (id === "claude-code") return "Claude Code";
	if (id === "t3") return "T3";
	if (id.startsWith("acpRegistry_")) {
		const slug = id.slice("acpRegistry_".length);
		return slug.charAt(0).toUpperCase() + slug.slice(1);
	}
	return id.charAt(0).toUpperCase() + id.slice(1);
}

export function splitT3Model(fullModel: string): {
	providerId: string;
	modelSlug: string;
} | null {
	const idx = fullModel.indexOf("/");
	if (idx <= 0 || idx === fullModel.length - 1) return null;
	return {
		providerId: fullModel.slice(0, idx),
		modelSlug: fullModel.slice(idx + 1),
	};
}

export function formatModelLabel(
	_providerId: string,
	modelSlug: string,
	liveModels?: readonly ReportedProviderModel[],
): string {
	const live = liveModels?.find((m) => m.id === modelSlug);
	if (live?.label) return live.label;
	return modelSlug;
}

export interface TierProviderCell {
	providerId: string;
	tier: RoutingTier;
	enabled: boolean;
	modelSlug: string | null;
	fullModel: string | null;
	effort: EffortLevel | null;
	context: string | null;
	frontier: boolean;
}

export function readTierProviderCell(
	policy: OrganizationRunnerPolicy,
	providerId: string,
	tier: RoutingTier,
): TierProviderCell {
	const menu = policy.routing.tools?.["t3"]?.menu ?? [];
	const prefix = `${providerId}/`;
	const menuChoice = menu.find(
		(choice) => choice.difficulty === tier && choice.model.startsWith(prefix),
	);
	if (menuChoice) {
		const modelSlug = menuChoice.model.slice(prefix.length);
		return {
			providerId,
			tier,
			enabled: true,
			modelSlug,
			fullModel: menuChoice.model,
			effort: runnerChoiceEffort(menuChoice) ?? null,
			context: menuChoice.context ?? null,
			frontier: menuChoice.frontier ?? tier !== "mechanical",
		};
	}

	// Fall back to checking rules if menu is absent.
	const matchingRule = policy.routing.rules.find((rule) => rule.name === tier);
	const route = matchingRule?.routes.find(
		(r) =>
			r.executor === "t3" &&
			r.model?.startsWith(prefix) &&
			(r.tier === tier || r.tier === undefined),
	);
	if (route?.model) {
		const modelSlug = route.model.slice(prefix.length);
		const rawEffort =
			typeof route.options?.reasoningEffort === "string"
				? (route.options.reasoningEffort as EffortLevel)
				: typeof route.options?.effort === "string"
					? (route.options.effort as EffortLevel)
					: (route.effort ?? null);
		return {
			providerId,
			tier,
			enabled: true,
			modelSlug,
			fullModel: route.model,
			effort: rawEffort,
			context: null,
			frontier: tier !== "mechanical",
		};
	}

	return {
		providerId,
		tier,
		enabled: false,
		modelSlug: null,
		fullModel: null,
		effort: null,
		context: null,
		frontier: tier !== "mechanical",
	};
}

export interface ProviderSummary {
	id: string;
	name: string;
	kind: "t3" | "direct";
	directExecutor?: LocalExecutor;
	connected: boolean | null;
	statusLabel: string;
	statusTone: "success" | "warning" | "error" | "secondary";
	statusSource?: string;
	billing: string;
	allowanceLeftPercent: number | null;
	resetsAt: string | null;
	allowanceSource?: string;
	backoffUntil: string | null;
	backoffKind: NonNullable<ReportedProviderStatus["backoffKind"]> | null;
	backoffSource?: string;
	subscriptionUse?: ReportedProviderStatus["subscriptionUse"];
	subscriptionUseSource?: string;
	pace: ReportedProviderStatus["pace"] | null;
	liveModels: ReportedProviderModel[];
	/** Set when runners report this provider as a model server on their machine. */
	reportedKind?: ReportedProviderStatus["kind"];
	/** Each machine that reports this provider, with the models it has. */
	machines: {
		source: string;
		machineName: string;
		connected: boolean;
		plan?: string;
		version?: string;
		account?: string;
		versionIssue?: ReportedProviderStatus["versionIssue"];
		recommendedVersion?: string;
		models: string[];
	}[];
	liveModelCount: number;
	liveModelsSource?: string;
	enabledInRunners: boolean;
	activeTierCount: number;
}

function collectLiveProvidersFromHealth(
	reports: readonly DispatcherHealthReport[],
) {
	const map = new Map<
		string,
		{ provider: ReportedProviderStatus; source: string; machineName: string }[]
	>();
	const sorted = [...reports].sort(
		(a, b) => Date.parse(b.observedAt) - Date.parse(a.observedAt),
	);
	for (const report of sorted) {
		if (report.stale || !report.running) continue;
		const executor =
			report.executor === "any-local"
				? "Any local runner"
				: formatProviderName(report.executor);
		const machineName = report.machineName ?? report.reporterId;
		const source = `${machineName} (${executor})`;
		for (const provider of report.duty?.providers ?? []) {
			const readings = map.get(provider.id) ?? [];
			readings.push({ provider, source, machineName });
			map.set(provider.id, readings);
		}
	}
	return map;
}

function collectPolicyModelsByProvider(
	policy: OrganizationRunnerPolicy,
): Map<string, Set<string>> {
	const result = new Map<string, Set<string>>();
	const add = (fullModel: string | undefined) => {
		if (!fullModel) return;
		const parsed = splitT3Model(fullModel);
		if (!parsed) return;
		let set = result.get(parsed.providerId);
		if (!set) {
			set = new Set<string>();
			result.set(parsed.providerId, set);
		}
		set.add(parsed.modelSlug);
	};
	for (const choice of policy.routing.tools?.["t3"]?.menu ?? []) {
		add(choice.model);
	}
	for (const rule of policy.routing.rules) {
		for (const route of rule.routes) {
			if (route.executor === "t3") add(route.model);
		}
	}
	return result;
}

export function resolveProviderSummaries(
	policy: OrganizationRunnerPolicy,
	healthReports: readonly DispatcherHealthReport[],
	now = Date.now(),
): ProviderSummary[] {
	const liveMap = collectLiveProvidersFromHealth(healthReports);
	const policyModels = collectPolicyModelsByProvider(policy);
	const menu = policy.routing.tools?.["t3"]?.menu ?? [];

	const providers = effectiveProviders(policy);
	// A provider that only serves chat has no coding routes to summarize.
	const providerIds: string[] = Object.keys(providers).filter(
		(id) => providers[id]?.executor || !providers[id]?.chatProviders?.length,
	);
	for (const id of liveMap.keys()) {
		if (!providerIds.includes(id)) providerIds.push(id);
	}
	for (const id of policyModels.keys()) {
		if (!providerIds.includes(id)) providerIds.push(id);
	}

	const freshRunnerCount = healthReports.filter(
		(r) => r.running && !r.stale,
	).length;
	const freshT3 = healthReports.some(
		(r) =>
			r.running &&
			!r.stale &&
			(r.executor === "t3" || r.executor === "any-local"),
	);

	return providerIds.map((id) => {
		const desc = providerDescriptor(providers, id);
		const readings = liveMap.get(id) ?? [];
		const latest = readings[0];
		const live = latest?.provider;
		const allowance = readings.find(
			({ provider }) => provider.allowanceLeftPercent != null,
		);
		// Keep the allowance, reset, and pace from the same runner report.
		const quota = allowance?.provider ?? live;
		const backoff = readings.find(
			({ provider }) => provider.backoffUntil !== undefined,
		);
		const backoffUntil = backoff?.provider.backoffUntil;
		const backoffActive = backoffUntil && Date.parse(backoffUntil) > now;
		const usage = readings.find(
			({ provider }) =>
				provider.subscriptionUse ?? provider.pace?.subscriptionUse,
		);
		const modelReading = readings.find(
			({ provider }) => provider.models !== undefined,
		);
		const models = modelReading?.provider.models ?? [];

		const billingFromMenu = menu.find(
			(c) => c.model.startsWith(`${id}/`) && c.context,
		)?.context;
		const billing = billingFromMenu ?? desc.defaultBilling;

		const activeTierCount =
			desc.kind === "direct"
				? policy.runners.includes(desc.directExecutor ?? "tedi")
					? 1
					: 0
				: ROUTING_TIERS.filter(
						(tier) => readTierProviderCell(policy, id, tier).enabled,
					).length;

		const enabledInRunners =
			desc.kind === "direct"
				? policy.runners.includes(desc.directExecutor ?? "tedi")
				: policy.runners.includes("t3") ||
					policy.runners.includes("any-local") ||
					(desc.directExecutor
						? policy.runners.includes(desc.directExecutor)
						: false);

		// Merge live models and models currently referenced in policy
		const modelMap = new Map<string, ReportedProviderModel>();
		for (const m of models) {
			modelMap.set(m.id, m);
		}
		for (const slug of policyModels.get(id) ?? []) {
			if (!modelMap.has(slug)) {
				modelMap.set(slug, { id: slug });
			}
		}

		let connected: boolean | null = null;
		let statusLabel = "No live runner";
		let statusTone: ProviderSummary["statusTone"] = "secondary";

		if (desc.id === "tedi") {
			connected = enabledInRunners;
			statusLabel = enabledInRunners ? "Enabled" : "Off";
			statusTone = enabledInRunners ? "success" : "secondary";
		} else if (live) {
			connected = live.connected;
			if (live.connected) {
				statusLabel = "Connected";
				statusTone = "success";
			} else if (live.status === "unauthenticated") {
				statusLabel = "Sign-in needed";
				statusTone = "warning";
			} else if (live.status === "disabled") {
				statusLabel = "Disabled on host";
				statusTone = "secondary";
			} else {
				statusLabel = "Not connected";
				statusTone = "error";
			}
		} else if (
			desc.directExecutor &&
			healthReports.some(
				(r) => r.running && !r.stale && r.executor === desc.directExecutor,
			)
		) {
			connected = true;
			statusLabel = "Connected";
			statusTone = "success";
		} else if (freshT3 && activeTierCount > 0) {
			connected = null;
			statusLabel = "Configured";
			statusTone = "secondary";
		} else if (freshRunnerCount === 0) {
			connected = null;
			statusLabel = "No runner online";
			statusTone = "secondary";
		} else {
			connected = false;
			statusLabel = "Not connected";
			statusTone = "secondary";
		}

		return {
			id,
			name: desc.name,
			kind: desc.kind,
			directExecutor: desc.directExecutor,
			reportedKind: readings.find(({ provider }) => provider.kind)?.provider
				.kind,
			machines: readings.map(({ provider, source, machineName }) => ({
				source,
				machineName,
				connected: provider.connected,
				plan: provider.planUsage?.plan,
				version: provider.version,
				account: provider.account,
				versionIssue: provider.versionIssue,
				recommendedVersion: provider.recommendedVersion,
				models: (provider.models ?? []).map((model) => model.id),
			})),
			connected,
			statusLabel,
			statusTone,
			statusSource: desc.id === "tedi" ? undefined : latest?.source,
			billing,
			allowanceLeftPercent: quota?.allowanceLeftPercent ?? null,
			resetsAt: quota?.resetsAt ?? null,
			allowanceSource: allowance?.source,
			backoffUntil: backoffActive ? backoffUntil : null,
			backoffKind: backoffActive
				? (backoff?.provider.backoffKind ?? "budget")
				: null,
			backoffSource: backoffActive ? backoff?.source : undefined,
			subscriptionUse:
				usage?.provider.subscriptionUse ??
				usage?.provider.pace?.subscriptionUse,
			subscriptionUseSource: usage?.source,
			pace: quota?.pace ?? null,
			liveModels: [...modelMap.values()],
			liveModelCount: models.length,
			liveModelsSource: modelReading?.source,
			enabledInRunners,
			activeTierCount,
		};
	});
}

function buildT3Options(
	providers: RunnerProviders,
	providerId: string,
	effort: EffortLevel | null,
): Record<string, string | boolean> | undefined {
	if (!effort || effort === "model-default") return undefined;
	const desc = providerDescriptor(providers, providerId);
	if (desc.effortOptionKey === "reasoningEffort") {
		return { reasoningEffort: effort };
	}
	if (desc.effortOptionKey === "effort") {
		return { effort };
	}
	return undefined;
}

function buildMenuChoice(
	providers: RunnerProviders,
	providerId: string,
	tier: RoutingTier,
	modelSlug: string,
	effort: EffortLevel | null,
	context: string | null,
): RunnerModelChoice {
	const desc = providerDescriptor(providers, providerId);
	const options =
		effort && effort !== "model-default"
			? desc.effortOptionKey === "reasoningEffort"
				? { reasoningEffort: effort }
				: desc.effortOptionKey === "effort"
					? { effort }
					: undefined
			: undefined;

	return {
		difficulty: tier,
		model: `${providerId}/${modelSlug}`,
		...(options ? { options } : {}),
		...(context?.trim() ? { context: context.trim() } : {}),
		frontier: tier !== "mechanical",
	};
}

/**
 * Updates one (provider, tier) cell in the runner policy, keeping both
 * `tools["t3"].menu` and `rules` synchronized.
 */
export function updateTierProviderCell(
	policy: OrganizationRunnerPolicy,
	providerId: string,
	tier: RoutingTier,
	next: {
		modelSlug: string;
		effort: EffortLevel | null;
		context?: string | null;
	} | null,
): OrganizationRunnerPolicy {
	const cloned: OrganizationRunnerPolicy = structuredClone(policy);
	const providers = effectiveProviders(policy);
	const prefix = `${providerId}/`;

	const existingTools = cloned.routing.tools ?? {};
	const existingHost = existingTools["t3"] ?? {
		strengths: "Default for most coding across connected T3 providers.",
	};
	const existingMenu = [...(existingHost.menu ?? [])];

	const existingContext =
		next?.context ??
		existingMenu.find((c) => c.model.startsWith(prefix) && c.context)
			?.context ??
		providerDescriptor(providers, providerId).defaultBilling;

	// 1. Update T3 menu
	const firstMatchIndex = existingMenu.findIndex(
		(c) => c.difficulty === tier && c.model.startsWith(prefix),
	);
	const filteredMenu = existingMenu.filter(
		(c) => !(c.difficulty === tier && c.model.startsWith(prefix)),
	);
	if (next) {
		const choice = buildMenuChoice(
			providers,
			providerId,
			tier,
			next.modelSlug.trim(),
			next.effort,
			existingContext,
		);
		const insertAt =
			firstMatchIndex >= 0
				? Math.min(firstMatchIndex, filteredMenu.length)
				: filteredMenu.length;
		filteredMenu.splice(insertAt, 0, choice);
	}

	cloned.routing.tools = {
		...existingTools,
		t3: {
			...existingHost,
			...(filteredMenu.length > 0 ? { menu: filteredMenu } : {}),
		},
	};
	if (filteredMenu.length === 0) {
		delete cloned.routing.tools["t3"]!.menu;
	}

	// 2. Synchronize rules that carry this tier's routes
	const newOptions = next
		? buildT3Options(providers, providerId, next.effort)
		: undefined;
	const newRoute = next
		? {
				executor: "t3" as const,
				model: `${providerId}/${next.modelSlug.trim()}`,
				tier,
				...(newOptions ? { options: newOptions } : {}),
			}
		: null;

	const tierMatchesRule = (ruleName: string) => {
		if (tier === "hard") return true;
		if (tier === "general") return ruleName !== "hard";
		return ruleName === "mechanical";
	};

	cloned.routing.rules = cloned.routing.rules.map((rule) => {
		if (!tierMatchesRule(rule.name)) return rule;
		const routes = [...rule.routes];
		const matchIdx = routes.findIndex(
			(r) =>
				r.executor === "t3" &&
				r.model?.startsWith(prefix) &&
				(r.tier === tier || (r.tier === undefined && rule.name === tier)),
		);
		if (newRoute) {
			if (matchIdx >= 0) {
				routes[matchIdx] = newRoute;
			} else {
				// Insert at the end of this tier's block in the rule
				let insertAt = routes.length;
				for (let i = routes.length - 1; i >= 0; i--) {
					if (routes[i]!.tier === tier) {
						insertAt = i + 1;
						break;
					}
				}
				routes.splice(insertAt, 0, newRoute);
			}
		} else if (matchIdx >= 0) {
			const remaining = routes.filter(
				(r) =>
					!(
						r.executor === "t3" &&
						r.model?.startsWith(prefix) &&
						(r.tier === tier || (r.tier === undefined && rule.name === tier))
					),
			);
			// Keep at least one route per rule so the schema stays valid
			if (remaining.length > 0) {
				return { ...rule, routes: remaining };
			}
		}
		return { ...rule, routes };
	});

	// 3. Keep opencodeModel in sync when OpenCode mechanical model is set to provider/model
	if (
		providerId === "opencode" &&
		tier === "mechanical" &&
		next &&
		/^[^/\s]+\/[^\s]+$/.test(next.modelSlug.trim())
	) {
		cloned.routing.opencodeModel = next.modelSlug.trim();
	}

	const parsed = organizationRunnerPolicySchema.safeParse(cloned);
	if (!parsed.success) {
		throw new Error(
			parsed.error.issues[0]?.message ?? "Updated policy failed validation",
		);
	}
	return parsed.data;
}

export function toggleDirectRunner(
	policy: OrganizationRunnerPolicy,
	executor: LocalExecutor,
	enabled: boolean,
): OrganizationRunnerPolicy {
	const cloned: OrganizationRunnerPolicy = structuredClone(policy);
	if (enabled) {
		if (!cloned.runners.includes(executor)) {
			cloned.runners.push(executor);
		}
	} else {
		cloned.runners = cloned.runners.filter((r) => r !== executor);
	}
	return organizationRunnerPolicySchema.parse(cloned);
}

export function updateClefDecisionSettings(
	policy: OrganizationRunnerPolicy,
	next: {
		decide?: "clef" | "rules";
		clefMinConfidence?: number;
	},
): OrganizationRunnerPolicy {
	const cloned: OrganizationRunnerPolicy = structuredClone(policy);
	if (next.decide !== undefined) cloned.routing.decide = next.decide;
	if (next.clefMinConfidence !== undefined)
		cloned.routing.clefMinConfidence = next.clefMinConfidence;
	return organizationRunnerPolicySchema.parse(cloned);
}

export function updateOrganizationSupervisionSettings(
	policy: OrganizationRunnerPolicy,
	next: {
		coordinated?: boolean;
		rules?: string | null;
	},
): OrganizationRunnerPolicy {
	const cloned: OrganizationRunnerPolicy = structuredClone(policy);
	if (next.coordinated !== undefined) {
		cloned.coordinated = next.coordinated;
	}
	if (next.rules !== undefined) {
		const trimmed = next.rules?.trim() ?? "";
		if (trimmed) cloned.rules = trimmed;
		else delete cloned.rules;
	}
	return organizationRunnerPolicySchema.parse(cloned);
}

export interface TierFallbackRoute {
	index: number;
	executor: LocalExecutor;
	providerId: string | null;
	modelSlug: string | null;
	effort: string | null;
	label: string;
}

export function readTierFallbackRoutes(
	policy: OrganizationRunnerPolicy,
	tier: RoutingTier,
): TierFallbackRoute[] {
	const rule = policy.routing.rules.find((r) => r.name === tier);
	if (!rule) return [];
	const providers = effectiveProviders(policy);
	const routes: TierFallbackRoute[] = [];
	for (const [index, route] of rule.routes.entries()) {
		if (route.tier && route.tier !== tier) continue;
		if (route.executor === "t3" && route.model) {
			const parsed = splitT3Model(route.model);
			const effort =
				typeof route.options?.reasoningEffort === "string"
					? route.options.reasoningEffort
					: typeof route.options?.effort === "string"
						? route.options.effort
						: null;
			routes.push({
				index,
				executor: route.executor,
				providerId: parsed?.providerId ?? null,
				modelSlug: parsed?.modelSlug ?? route.model,
				effort,
				label: parsed
					? `${formatProviderName(parsed.providerId, providers)} · ${formatModelLabel(parsed.providerId, parsed.modelSlug)}`
					: route.model,
			});
		} else {
			routes.push({
				index,
				executor: route.executor,
				providerId: null,
				modelSlug: route.model ?? null,
				effort: route.effort ?? null,
				label: route.model
					? `${formatProviderName(route.executor, providers)} · ${route.model}`
					: formatProviderName(route.executor, providers),
			});
		}
	}
	return routes;
}

export function moveTierFallbackRoute(
	policy: OrganizationRunnerPolicy,
	tier: RoutingTier,
	fromRouteIndex: number,
	toRouteIndex: number,
): OrganizationRunnerPolicy {
	const cloned: OrganizationRunnerPolicy = structuredClone(policy);
	const rule = cloned.routing.rules.find((r) => r.name === tier);
	if (
		!rule ||
		fromRouteIndex < 0 ||
		toRouteIndex < 0 ||
		fromRouteIndex >= rule.routes.length ||
		toRouteIndex >= rule.routes.length ||
		fromRouteIndex === toRouteIndex
	) {
		return policy;
	}
	const [moved] = rule.routes.splice(fromRouteIndex, 1);
	if (moved) {
		rule.routes.splice(toRouteIndex, 0, moved);
	}
	return organizationRunnerPolicySchema.parse(cloned);
}

export function addWorkModelPin(
	policy: OrganizationRunnerPolicy,
	pin: { workItemId: string; executor: LocalExecutor; model: string },
): OrganizationRunnerPolicy {
	const cloned: OrganizationRunnerPolicy = structuredClone(policy);
	const existing = cloned.routing.workModels ?? [];
	const filtered = existing.filter(
		(p) => !(p.workItemId === pin.workItemId && p.executor === pin.executor),
	);
	filtered.push({
		workItemId: pin.workItemId.trim(),
		executor: pin.executor,
		model: pin.model.trim(),
	});
	cloned.routing.workModels = filtered;
	return organizationRunnerPolicySchema.parse(cloned);
}

export function removeWorkModelPin(
	policy: OrganizationRunnerPolicy,
	workItemId: string,
	executor: LocalExecutor,
): OrganizationRunnerPolicy {
	const cloned: OrganizationRunnerPolicy = structuredClone(policy);
	cloned.routing.workModels = (cloned.routing.workModels ?? []).filter(
		(p) => !(p.workItemId === workItemId && p.executor === executor),
	);
	return organizationRunnerPolicySchema.parse(cloned);
}

/**
 * Produces plain-English diff lines between two runner policies.
 * Used for both revision history diffs and save confirmation messages.
 */
export function diffRunnerPolicies(
	previous: OrganizationRunnerPolicy | null,
	next: OrganizationRunnerPolicy,
	workTitles?: ReadonlyMap<string, string>,
): string[] {
	if (!previous) {
		return ["Created initial organization runner policy."];
	}
	previous = {
		...previous,
		routing: mapRunnerExecutorNames(previous.routing, currentExecutorName),
	};
	next = {
		...next,
		routing: mapRunnerExecutorNames(next.routing, currentExecutorName),
	};
	const lines: string[] = [];

	if (previous.backgroundModelRef !== next.backgroundModelRef)
		lines.push(
			`Background model: ${next.backgroundModelRef ?? "Platform default"}`,
		);

	// 1. Compare tier x provider cells
	const providers = {
		...effectiveProviders(previous),
		...effectiveProviders(next),
	};
	const allProviders = new Set<string>(
		Object.entries(providers)
			.filter(([, p]) => p.executor !== "tedi")
			.map(([id]) => id),
	);
	for (const p of [previous, next]) {
		for (const choice of p.routing.tools?.["t3"]?.menu ?? []) {
			const parsed = splitT3Model(choice.model);
			if (parsed) allProviders.add(parsed.providerId);
		}
	}

	const formatCell = (cell: TierProviderCell) => {
		if (!cell.enabled || !cell.modelSlug) return "off";
		return cell.effort ? `${cell.modelSlug} (${cell.effort})` : cell.modelSlug;
	};

	for (const providerId of allProviders) {
		const name = formatProviderName(providerId, providers);
		for (const tier of ROUTING_TIERS) {
			const before = readTierProviderCell(previous, providerId, tier);
			const after = readTierProviderCell(next, providerId, tier);
			const beforeText = formatCell(before);
			const afterText = formatCell(after);
			if (beforeText !== afterText) {
				if (!before.enabled && after.enabled) {
					lines.push(`${name} · ${tier}: enabled with ${afterText}`);
				} else if (before.enabled && !after.enabled) {
					lines.push(`${name} · ${tier}: turned off (was ${beforeText})`);
				} else {
					lines.push(`${name} · ${tier}: ${beforeText} → ${afterText}`);
				}
			}
		}
	}

	lines.push(...diffRunnerProviders(previous, next));

	// 2. Compare Clef settings
	const prevDecide = previous.routing.decide ?? "clef";
	const nextDecide = next.routing.decide ?? "clef";
	if (prevDecide !== nextDecide) {
		lines.push(
			`Decision mode: ${prevDecide === "clef" ? "Clef" : "Rules only"} → ${nextDecide === "clef" ? "Clef" : "Rules only"}`,
		);
	}

	// 3. Compare enabled runners
	const prevRunners = new Set(previous.runners);
	const nextRunners = new Set(next.runners);
	for (const r of nextRunners) {
		if (!prevRunners.has(r))
			lines.push(`Enabled runner: ${formatProviderName(r, providers)}`);
	}
	for (const r of prevRunners) {
		if (!nextRunners.has(r))
			lines.push(`Disabled runner: ${formatProviderName(r, providers)}`);
	}

	if (Boolean(previous.coordinated) !== Boolean(next.coordinated)) {
		lines.push(
			`Coordinated supervision across connected Macs: ${previous.coordinated ? "on" : "off"} → ${next.coordinated ? "on" : "off"}`,
		);
	}
	if (
		(previous.machineWriteMode ?? "allow") !==
		(next.machineWriteMode ?? "allow")
	) {
		lines.push(
			next.machineWriteMode === "off"
				? "Disabled machine write tools across the organization"
				: "Allowed machine write tools according to each machine's settings",
		);
	}
	if ((previous.rules ?? "") !== (next.rules ?? "")) {
		lines.push(
			next.rules
				? `Supervision rules skill: ${previous.rules ?? "none"} → ${next.rules}`
				: `Cleared supervision rules skill (was ${previous.rules})`,
		);
	}
	if (
		JSON.stringify(previous.opencodeSetup ?? null) !==
		JSON.stringify(next.opencodeSetup ?? null)
	) {
		lines.push("Updated shared OpenCode providers and vault references");
	}

	// 4. Compare Work model pins
	const pinKey = (p: { workItemId: string; executor: string }) =>
		`${p.workItemId}:${p.executor}`;
	const prevPins = new Map(
		(previous.routing.workModels ?? []).map((p) => [pinKey(p), p]),
	);
	const nextPins = new Map(
		(next.routing.workModels ?? []).map((p) => [pinKey(p), p]),
	);
	for (const [key, pin] of nextPins) {
		const before = prevPins.get(key);
		const title = workTitles?.get(pin.workItemId) || "Unknown Work Item";
		if (!before) {
			lines.push(
				`Pinned ${title} to ${formatProviderName(pin.executor, providers)} (${pin.model})`,
			);
		} else if (before.model !== pin.model) {
			lines.push(
				`${title} pin on ${formatProviderName(pin.executor, providers)}: ${before.model} → ${pin.model}`,
			);
		}
	}
	for (const [key, pin] of prevPins) {
		if (!nextPins.has(key)) {
			lines.push(
				`Unpinned ${workTitles?.get(pin.workItemId) || "Unknown Work Item"} from ${formatProviderName(pin.executor, providers)}`,
			);
		}
	}

	// 5. Compare fallback order if nothing else changed or order shifted
	for (const tier of ROUTING_TIERS) {
		const prevOrder = readTierFallbackRoutes(previous, tier)
			.map((r) => r.label)
			.join(" → ");
		const nextOrder = readTierFallbackRoutes(next, tier)
			.map((r) => r.label)
			.join(" → ");
		if (prevOrder !== nextOrder && lines.length === 0) {
			lines.push(`Updated ${tier} fallback order`);
		}
	}

	if ((previous.tedixCredits ?? "on") !== (next.tedixCredits ?? "on"))
		lines.push(`Tedix credits turned ${next.tedixCredits ?? "on"}`);
	if (
		(previous.sourceOrder ?? []).join(",") !==
		(next.sourceOrder ?? []).join(",")
	)
		lines.push("Changed the order of sources");

	if (lines.length === 0) {
		lines.push("Policy settings updated.");
	}
	return lines;
}

/** Switch Tedix credits on or off; off means Tedix runs no AI it bills for the organization. */
export function setTedixCredits(
	policy: OrganizationRunnerPolicy,
	on: boolean,
): OrganizationRunnerPolicy {
	const { tedixCredits: _previous, ...rest } = policy;
	return on ? rest : { ...rest, tedixCredits: "off" };
}

/** Move one source a place up or down; the whole order is saved. */
export function moveSource(
	policy: OrganizationRunnerPolicy,
	providers: RunnerProviders,
	providerId: string,
	direction: -1 | 1,
): OrganizationRunnerPolicy {
	const ids = orderedProviders(providers, policy.sourceOrder).map(([id]) => id);
	const from = ids.indexOf(providerId);
	const to = from + direction;
	if (from < 0 || to < 0 || to >= ids.length) return policy;
	[ids[from], ids[to]] = [ids[to]!, ids[from]!];
	return { ...policy, sourceOrder: ids };
}

/** Drivers an organization can add a provider for, as the Add provider dialog offers them. */
export interface ProviderTemplate {
	key: string;
	label: string;
	/** The provider id a new instance starts from. */
	id: string;
	provider: Omit<RunnerProvider, "name" | "models">;
}

/** How each provider kind reads on the Models page. */
export const PROVIDER_KIND_LABELS: Record<RunnerProviderKind, string> = {
	tedix_included: "Included with Tedix",
	api_key: "Own API key",
	gateway: "Own AI gateway",
	subscription: "Plan on a runner",
	local: "On your machines",
};

const openCodeTemplate = (
	key: string,
	label: string,
	namespace: string,
	provider: Pick<RunnerProvider, "billing" | "priceList">,
): ProviderTemplate => ({
	key,
	label,
	id: `opencode/${namespace}`,
	provider: {
		kind: "local",
		enabled: true,
		efforts: [],
		executor: "opencode",
		...provider,
	},
});

export const PROVIDER_TEMPLATES: readonly ProviderTemplate[] = [
	{
		key: "codex",
		label: "Codex",
		id: "codex",
		provider: {
			kind: "subscription",
			enabled: true,
			billing: "ChatGPT plan",
			efforts: ["low", "medium", "high", "xhigh"],
			effortOption: "reasoningEffort",
			executor: "codex",
			vendor: "openai",
			priceList: { provider: "openai", fallback: ["azure-openai"] },
		},
	},
	{
		key: "claude",
		label: "Claude",
		id: "claudeAgent",
		provider: {
			kind: "subscription",
			enabled: true,
			billing: "Claude plan",
			efforts: ["low", "medium", "high", "xhigh", "max"],
			effortOption: "effort",
			executor: "claude-code",
			vendor: "anthropic",
			priceList: { provider: "anthropic" },
		},
	},
	openCodeTemplate(
		"opencode-bedrock",
		"OpenCode · Amazon Bedrock",
		"amazon-bedrock",
		{
			billing: "AWS credits",
			priceList: { provider: "aws-bedrock" },
		},
	),
	openCodeTemplate("opencode-azure", "OpenCode · Azure", "azure", {
		billing: "Azure credits",
		priceList: { provider: "azure-openai", fallback: ["openai"] },
	}),
	openCodeTemplate("opencode-anthropic", "OpenCode · Anthropic", "anthropic", {
		billing: "Anthropic API",
		priceList: { provider: "anthropic" },
	}),
	openCodeTemplate("opencode-openai", "OpenCode · OpenAI", "openai", {
		billing: "OpenAI API",
		priceList: { provider: "openai", fallback: ["azure-openai"] },
	}),
	openCodeTemplate(
		"opencode-openrouter",
		"OpenCode · OpenRouter",
		"openrouter",
		{
			billing: "OpenRouter credits",
			priceList: { provider: "openrouter" },
		},
	),
	{
		key: "devin",
		label: "Devin",
		id: "acpRegistry_devin",
		provider: {
			kind: "subscription",
			enabled: true,
			billing: "Devin plan",
			efforts: [],
			executor: "devin",
			vendor: "devin",
		},
	},
	{
		key: "antigravity",
		label: "Antigravity",
		id: "antigravity",
		provider: {
			kind: "subscription",
			enabled: true,
			billing: "Google Gemini via Antigravity",
			efforts: [],
			executor: "antigravity",
			vendor: "google",
			priceList: { provider: "google", fallback: ["google-vertex"] },
		},
	},
];

function withProviders(
	policy: OrganizationRunnerPolicy,
	change: (providers: RunnerProviders) => void,
): OrganizationRunnerPolicy {
	const next: OrganizationRunnerPolicy = structuredClone(policy);
	const providers = structuredClone(effectiveProviders(policy));
	change(providers);
	next.providers = providers;
	return organizationRunnerPolicySchema.parse(next);
}

const slugOf = (text: string) =>
	text
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-|-$/g, "");

/** Add a provider from a driver template. A second instance of a driver gets its own id. */
export function addProvider(
	policy: OrganizationRunnerPolicy,
	input: { templateKey: string; name: string },
): { policy: OrganizationRunnerPolicy; id: string } {
	const template = PROVIDER_TEMPLATES.find((t) => t.key === input.templateKey);
	if (!template) throw new Error("Choose a provider type.");
	const name = input.name.trim();
	if (!name) throw new Error("Name the provider.");
	let id = template.id;
	const result = withProviders(policy, (providers) => {
		if (providers[id]) id = `${template.id}-${slugOf(name) || "2"}`;
		if (providers[id])
			throw new Error(`A provider with id ${id} already exists.`);
		providers[id] = {
			...template.provider,
			name,
			models: {},
		};
	});
	return { policy: result, id };
}

export const API_KEY_VENDOR_LABELS: Record<ApiKeyVendor, string> = {
	"aws-bedrock": "Amazon Bedrock",
	anthropic: "Anthropic",
	openai: "OpenAI",
	"azure-openai": "Azure OpenAI",
	"workers-ai": "Cloudflare Workers AI",
	google: "Google Gemini",
};

/** The chat model providers an organization's own key serves. */
const KEY_CHAT_PROVIDERS: Partial<Record<ApiKeyVendor, ModelProviderId[]>> = {
	"aws-bedrock": ["aws-bedrock"],
	"azure-openai": ["azure-openai"],
	anthropic: ["anthropic"],
	openai: ["openai"],
	"workers-ai": ["workers-ai"],
	google: ["google"],
};

/** Save a named key instance, keeping its settings and models on rotation. */
export function setProviderKey(
	policy: OrganizationRunnerPolicy,
	input: {
		id: string;
		name: string;
		apiKey: RunnerProviderApiKey;
		enabled: boolean;
	},
): OrganizationRunnerPolicy {
	return withProviders(policy, (providers) => {
		const existing = providers[input.id];
		if (existing && existing.apiKey?.vendor !== input.apiKey.vendor)
			throw new Error("That provider has a different vendor.");
		providers[input.id] = {
			kind: "api_key",
			billing: "Your own key: the vendor bills you, Tedix adds no fee",
			chatProviders: KEY_CHAT_PROVIDERS[input.apiKey.vendor],
			efforts: [],
			models: {},
			...existing,
			name: input.name,
			apiKey: input.apiKey,
			enabled: input.enabled,
		};
	});
}

export type RunnerProviderGateway = NonNullable<RunnerProvider["gateway"]>;

/** The organization secret that holds a gateway's key or token. */
export const gatewaySecretName = (providerId: string) =>
	`${providerId.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}_KEY`;

/** The organization secret that holds one extra header's value of a gateway. */
export const gatewayHeaderSecretName = (providerId: string, header: string) =>
	`${providerId.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}_HEADER_${header.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}`;

/**
 * Read `Name: value` lines. Returns the headers and the first bad line, so
 * the dialog can say what to fix.
 */
export function parseGatewayHeaderLines(text: string): {
	headers: Array<{ name: string; value: string }>;
	error?: string;
} {
	const headers: Array<{ name: string; value: string }> = [];
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		const colon = line.indexOf(":");
		const name = line.slice(0, colon).trim();
		const value = line.slice(colon + 1).trim();
		if (colon < 1 || !value || !/^[A-Za-z][A-Za-z0-9-]{0,63}$/.test(name))
			return {
				headers,
				error: `Write each header as Name: value (${line.trim().slice(0, 40)})`,
			};
		if (headers.some((h) => h.name.toLowerCase() === name.toLowerCase()))
			return { headers, error: `${name} appears twice` };
		headers.push({ name, value });
	}
	return { headers };
}

/** The secret a gateway's settings name. */
export const gatewaySecretRef = (gateway: RunnerProviderGateway) =>
	gateway.type === "cloudflare-ai-gateway"
		? gateway.tokenSecretRef
		: gateway.keySecretRef;

/**
 * Add or update the organization's own AI gateway. Chat offers each model it
 * lists, as `gateway/<name>/<model>`; the gateway bills those calls itself.
 */
export function setGatewayProvider(
	policy: OrganizationRunnerPolicy,
	input: {
		id: string;
		name: string;
		gateway: RunnerProviderGateway;
		enabled: boolean;
		/** Model ids to offer; models already listed stay. */
		models: string[];
	},
): OrganizationRunnerPolicy {
	return withProviders(policy, (providers) => {
		const existing = providers[input.id];
		if (existing && existing.kind !== "gateway")
			throw new Error(`A provider with id ${input.id} already exists.`);
		const models = { ...existing?.models };
		for (const model of input.models) {
			const id = model.trim();
			if (id && !/\s/.test(id) && !models[id]) models[id] = {};
		}
		providers[input.id] = {
			name: input.name.trim(),
			kind: "gateway",
			enabled: input.enabled,
			billing: "Your own gateway: it bills you, Tedix adds no fee",
			...(existing?.monthlySpendLimitUsd
				? { monthlySpendLimitUsd: existing.monthlySpendLimitUsd }
				: {}),
			gateway: input.gateway,
			efforts: [],
			models,
		};
	});
}

/** Set or clear a provider's monthly spend limit in US dollars. */
export function setProviderSpendLimit(
	policy: OrganizationRunnerPolicy,
	providerId: string,
	limitUsd: number | null,
) {
	return withProviders(policy, (providers) => {
		const provider = providers[providerId];
		if (!provider) throw new Error("That provider no longer exists.");
		const { monthlySpendLimitUsd: _old, ...rest } = provider;
		providers[providerId] =
			limitUsd === null ? rest : { ...rest, monthlySpendLimitUsd: limitUsd };
	});
}

/** Turn the owner's standing approval of coding Work on an own key or gateway on or off. */
export function setProviderUseForCodingWork(
	policy: OrganizationRunnerPolicy,
	providerId: string,
	on: boolean,
) {
	return withProviders(policy, (providers) => {
		const provider = providers[providerId];
		if (!provider) throw new Error("That provider no longer exists.");
		const { useForCodingWork: _old, ...rest } = provider;
		providers[providerId] = on ? { ...rest, useForCodingWork: true } : rest;
	});
}

export const PROVIDER_EFFORT_LEVELS = [
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
] as const;

/** Save the efforts a provider offers, strongest last; at least one stays on. */
export function setProviderEfforts(
	policy: OrganizationRunnerPolicy,
	providerId: string,
	efforts: readonly string[],
) {
	const chosen = PROVIDER_EFFORT_LEVELS.filter((level) =>
		efforts.includes(level),
	);
	if (chosen.length === 0) throw new Error("Keep at least one effort on.");
	return withProviders(policy, (providers) => {
		const provider = providers[providerId];
		if (!provider) throw new Error("That provider no longer exists.");
		providers[providerId] = { ...provider, efforts: chosen };
	});
}

export function removeProvider(
	policy: OrganizationRunnerPolicy,
	providerId: string,
) {
	return withProviders(policy, (providers) => {
		delete providers[providerId];
	});
}

export function providerRemovalUses(input: {
	id: string;
	policy: OrganizationRunnerPolicy;
	chatCatalog: {
		personChatModelRef?: string | null;
		models: readonly ModelCatalogModel[];
	};
	work: readonly Pick<WorkItem, "id" | "title" | "metadata">[];
	machines: readonly Pick<ProviderSummary["machines"][number], "source">[];
}) {
	const { id, policy, chatCatalog, work, machines } = input;
	const providers = Object.fromEntries(
		orderedProviders(effectiveProviders(policy), policy.sourceOrder),
	);
	const provider = providers[id];
	if (!provider) return [];

	const uses: { key: string; label: string }[] = [];
	for (const [purpose, ref] of [
		["Chat default model", chatCatalog.personChatModelRef],
		["Background model", policy.backgroundModelRef],
	] as const) {
		const model = chatCatalog.models.find((model) => model.ref === ref);
		if (!model || !provider.enabled) continue;
		const vendor = provider.apiKey?.vendor;
		const servesModel =
			provider.kind === "gateway"
				? gatewayForModelRef(providers, model.ref)?.id === id
				: vendor
					? vendor === model.provider &&
						providerKeyFor(providers, vendor, model.modelId)?.id === id
					: provider.chatProviders?.includes(model.provider);
		if (servesModel)
			uses.push({
				key: `${purpose}:${model.ref}`,
				label: `${purpose}: ${model.presentation?.displayName ?? model.label}`,
			});
	}

	const usesProvider = (executor: string, model?: string) =>
		routeProvider(providers, { tool: executor, model: model ?? null })?.id ===
		id;
	for (const [ruleIndex, rule] of policy.routing.rules.entries()) {
		for (const [routeIndex, route] of rule.routes.entries()) {
			if (!usesProvider(route.executor, route.model)) continue;
			const target = [route.tier, route.model ?? route.executor]
				.filter(Boolean)
				.join(" · ");
			uses.push({
				key: `route:${ruleIndex}:${routeIndex}:${rule.name}:${target}`,
				label: `Routing rule ${rule.name}: ${target}`,
			});
		}
	}
	for (const [executor, tool] of Object.entries(policy.routing.tools ?? {})) {
		for (const model of new Set(tool?.menu?.map((choice) => choice.model))) {
			if (usesProvider(executor, model))
				uses.push({
					key: `menu:${executor}:${model}`,
					label: `Routing menu for ${formatProviderName(executor)}: ${model}`,
				});
		}
	}

	const workTitles = new Map(work.map((item) => [item.id, item.title]));
	const pins: { workItemId: string; executor: string; model: string }[] = [
		...(policy.routing.workModels ?? []),
	];
	for (const item of work) {
		const pin = laneDispatchModelRequirement(item.metadata?.laneDispatch);
		if (pin) pins.push({ workItemId: item.id, ...pin });
	}
	const seenPins = new Set<string>();
	for (const { workItemId, executor, model } of pins) {
		const key = `work:${workItemId}:${executor}:${model}`;
		if (!usesProvider(executor, model) || seenPins.has(key)) continue;
		seenPins.add(key);
		uses.push({
			key,
			label: `Pinned Work ${workTitles.get(workItemId) ?? workItemId}: ${model}`,
		});
	}
	for (const source of new Set(machines.map((machine) => machine.source)))
		uses.push({ key: `machine:${source}`, label: `Reported by ${source}` });
	return uses;
}

export function setProviderEnabled(
	policy: OrganizationRunnerPolicy,
	providerId: string,
	enabled: boolean,
	/** A reported provider the policy does not list yet is added with this entry. */
	create?: RunnerProvider,
) {
	return withProviders(policy, (providers) => {
		const provider = providers[providerId] ?? create;
		if (!provider) return;
		providers[providerId] = { ...provider, enabled };
	});
}

/**
 * A model server a runner reports that the policy does not list yet. It starts
 * off: an organization turns it on before Clef routes Work to it.
 */
export function reportedLocalProvider(
	summary: ProviderSummary,
): RunnerProvider {
	return {
		name: summary.name,
		kind: "local",
		enabled: false,
		billing: "Runs on your own machine",
		efforts: [],
		executor: "opencode",
		models: {},
	};
}

/** Show or hide one model; a model the policy did not list yet gets a row. */
export function setModelHidden(
	policy: OrganizationRunnerPolicy,
	providerId: string,
	slug: string,
	hidden: boolean,
) {
	return withProviders(policy, (providers) => {
		const provider = providers[providerId];
		if (!provider) return;
		const model = { ...provider.models[slug] };
		if (hidden) model.hidden = true;
		else delete model.hidden;
		provider.models[slug] = model;
	});
}

/** Set the good-at line Clef reads for one model. An empty line clears it. */
export function setModelGoodAt(
	policy: OrganizationRunnerPolicy,
	providerId: string,
	slug: string,
	goodAt: string,
) {
	return withProviders(policy, (providers) => {
		const provider = providers[providerId];
		if (!provider) return;
		const model = { ...provider.models[slug] };
		const line = goodAt.trim();
		if (line) model.goodAt = line;
		else delete model.goodAt;
		provider.models[slug] = model;
	});
}

/** The limits and prices an admin can set on a model models.dev does not list. */
export type ModelLimitsAndPrices = Pick<RunnerProviderModel, "limit" | "cost">;

/** Set context, output limit and prices for one model; a missing field clears it. */
export function setModelLimitsAndPrices(
	policy: OrganizationRunnerPolicy,
	providerId: string,
	slug: string,
	values: ModelLimitsAndPrices,
) {
	return withProviders(policy, (providers) => {
		const model = providers[providerId]?.models[slug];
		if (!model) return;
		const limit = { ...model.limit, ...values.limit };
		const cost = { ...model.cost, ...values.cost };
		model.limit = Object.values(limit).some((value) => value !== undefined)
			? limit
			: undefined;
		model.cost = Object.values(cost).some((value) => value !== undefined)
			? cost
			: undefined;
	});
}

export function addCustomModel(
	policy: OrganizationRunnerPolicy,
	providerId: string,
	slug: string,
) {
	const id = slug.trim();
	if (!id || /\s/.test(id)) throw new Error("A model id has no spaces.");
	return withProviders(policy, (providers) => {
		const provider = providers[providerId];
		if (provider && !provider.models[id]) provider.models[id] = {};
	});
}

/**
 * Add listed models that the provider does not have yet, hidden until
 * someone turns them on. Models already listed keep their settings.
 */
export function addListedProviderModels(
	policy: OrganizationRunnerPolicy,
	providerId: string,
	listed: string[],
): { policy: OrganizationRunnerPolicy; added: string[] } {
	const known = effectiveProviders(policy)[providerId]?.models ?? {};
	const added = [
		...new Set(listed.map((id) => id.trim()).filter((id) => id)),
	].filter((id) => id.length <= 200 && !/\s/.test(id) && !(id in known));
	if (added.length === 0) return { policy, added };
	return {
		policy: withProviders(policy, (providers) => {
			const provider = providers[providerId];
			if (!provider) return;
			for (const id of added) provider.models[id] = { hidden: true };
		}),
		added,
	};
}

/** What a provider test found, in plain words for the Providers page. */
export function describeProviderTest(
	status: "ok" | "auth_failed" | "unreachable" | "no_models",
	models: number,
): string {
	switch (status) {
		case "ok":
			return models
				? `Works. The key can use ${models} ${models === 1 ? "model" : "models"}; pick the ones to turn on.`
				: "Works. This provider lists no models, so add the model ids you want by hand.";
		case "auth_failed":
			return "The provider refused the key. Replace it with a key that is valid and allowed to make calls.";
		case "unreachable":
			return "Tedix could not get an answer from the provider. Check the address and that the service is up, then test again.";
		case "no_models":
			return "The key is accepted but no model is available to it. Check the plan or project the key belongs to.";
	}
}

/** Plain lines for provider changes, for the revision note. */
export function diffRunnerProviders(
	previous: OrganizationRunnerPolicy,
	next: OrganizationRunnerPolicy,
): string[] {
	const before = effectiveProviders(previous);
	const after = effectiveProviders(next);
	const lines: string[] = [];
	for (const [id, provider] of Object.entries(before))
		if (!after[id]) lines.push(`Removed provider ${provider.name}`);
	for (const [id, provider] of Object.entries(after)) {
		const was = before[id];
		if (!was) {
			lines.push(`Added provider ${provider.name}`);
			continue;
		}
		const start = lines.length;
		if (was.name !== provider.name)
			lines.push(`Renamed ${was.name} to ${provider.name}`);
		if (stableStringify(was.apiKey) !== stableStringify(provider.apiKey))
			lines.push(`${provider.name}: updated key settings`);
		if (stableStringify(was.gateway) !== stableStringify(provider.gateway))
			lines.push(`${provider.name}: updated gateway settings`);
		if (was.monthlySpendLimitUsd !== provider.monthlySpendLimitUsd)
			lines.push(
				provider.monthlySpendLimitUsd === undefined
					? `${provider.name}: removed spend limit`
					: `${provider.name}: spend limit $${provider.monthlySpendLimitUsd} a month`,
			);
		if (
			(was.useForCodingWork === true) !==
			(provider.useForCodingWork === true)
		)
			lines.push(
				`${provider.name}: ${provider.useForCodingWork ? "used for coding Work without asking each time" : "coding Work asks for approval again"}`,
			);
		if (was.efforts.join() !== provider.efforts.join())
			lines.push(
				`${provider.name}: efforts ${provider.efforts.join(", ") || "none"}`,
			);
		if (was.enabled !== provider.enabled)
			lines.push(
				`${provider.name}: ${provider.enabled ? "turned on" : "turned off"}`,
			);
		if (was.kind !== provider.kind)
			lines.push(
				`${provider.name}: now ${PROVIDER_KIND_LABELS[provider.kind].toLowerCase()}`,
			);
		for (const slug of Object.keys(was.models))
			if (!provider.models[slug])
				lines.push(`${provider.name}: removed model ${slug}`);
		for (const [slug, model] of Object.entries(provider.models)) {
			const old = was.models[slug];
			if (!old) lines.push(`${provider.name}: added model ${slug}`);
			if (Boolean(old?.hidden) !== Boolean(model.hidden))
				lines.push(
					`${provider.name}: ${model.hidden ? "hid" : "showed"} ${slug}`,
				);
			if ((old?.goodAt ?? "") !== (model.goodAt ?? ""))
				lines.push(`${provider.name}: changed what ${slug} is good at`);
			if (
				old?.limit?.context !== model.limit?.context ||
				old?.limit?.output !== model.limit?.output ||
				old?.cost?.input !== model.cost?.input ||
				old?.cost?.output !== model.cost?.output
			)
				lines.push(`${provider.name}: changed limits or prices of ${slug}`);
		}
		if (
			lines.length === start &&
			stableStringify(was) !== stableStringify(provider)
		)
			lines.push(`${provider.name}: updated provider settings`);
	}
	return lines;
}
