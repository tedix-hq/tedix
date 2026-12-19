import {
	type OrganizationRunnerPolicy,
	type RunnerProviders,
	organizationRunnerPolicySchema,
} from "@tedix/api-contract/schemas/runner-policy";
import {
	type LocalExecutor,
	type RoutingTier,
	type RunnerModelChoice,
} from "@tedix/api-contract/schemas/runner-routing";
import { effectiveProviders } from "@tedix/api-contract/utils/runner-provider-resolution";
import type { EffortLevel } from "./runner-policy";
import {
	formatModelLabel,
	formatProviderName,
	providerDescriptor,
	splitT3Model,
} from "./runner-policy-providers-read";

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
			if (remaining.length === 0) {
				throw new Error(
					"This tier needs at least one route. Add another before removing this one.",
				);
			}
			return { ...rule, routes: remaining };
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
	const workItemId = pin.workItemId.trim();
	const model = pin.model.trim();
	const cloned: OrganizationRunnerPolicy = structuredClone(policy);
	const existing = cloned.routing.workModels ?? [];
	const filtered = existing.filter(
		(p) => !(p.workItemId === workItemId && p.executor === pin.executor),
	);
	filtered.push({ workItemId, executor: pin.executor, model });
	cloned.routing.workModels = filtered;
	return organizationRunnerPolicySchema.parse(cloned);
}

export function removeWorkModelPin(
	policy: OrganizationRunnerPolicy,
	workItemId: string,
	executor: LocalExecutor,
): OrganizationRunnerPolicy {
	const trimmedWorkItemId = workItemId.trim();
	const cloned: OrganizationRunnerPolicy = structuredClone(policy);
	cloned.routing.workModels = (cloned.routing.workModels ?? []).filter(
		(p) => !(p.workItemId === trimmedWorkItemId && p.executor === executor),
	);
	return organizationRunnerPolicySchema.parse(cloned);
}
