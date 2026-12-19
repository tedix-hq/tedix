import {
	internalToolCache,
	internalToolCacheKey,
	loadInternalTools,
} from "./aggregate-internal-tool-cache";
import {
	toInternalResolveResult,
	type UpstreamAppWithTools,
} from "./aggregate-internal-tool-hydration";
import type {
	AggregateSourceRef,
	InternalResolveResult,
	InternalToolSelection,
} from "./aggregate-types";
import { getApiClient } from "./lib/api-client";
import { StepBudgetExceededError, withStepBudget } from "./lib/step-budget";
import { contentFreeMcpException, createMcpLogger } from "./log";
import { UPSTREAM_ATTEMPT_TIMEOUT_MS } from "./upstream";

const log = createMcpLogger("mcp.router");

/**
 * Cycle guard. The resolution stack records each ancestor's app id and current
 * slug, so an id-linked entry is caught by id and a slug entry by slug,
 * whichever way the ancestor itself was linked.
 */
export function isAggregateSourceVisited(
	visited: Set<string>,
	ref: AggregateSourceRef,
): boolean {
	return ref.appId ? visited.has(ref.appId) : visited.has(ref.slug);
}

export async function resolveUpstreamToolsInternally(
	source: AggregateSourceRef,
	env: CloudflareEnv,
	selection?: InternalToolSelection,
	activationEpoch = "direct",
	cacheable = true,
	ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<InternalResolveResult> {
	const upstreamSlug = source.slug;
	const cacheKey = internalToolCacheKey(source, selection, activationEpoch);
	const cached = cacheable ? internalToolCache.get(cacheKey) : undefined;
	if (cached && cached.expiresAt > Date.now()) return cached.result;

	try {
		const client = getApiClient({
			serviceFetch: env.API_SERVICE,
		});
		const selectionInput = {
			...(selection?.projection ? { projection: selection.projection } : {}),
			...(selection?.endpointPrefixes?.length
				? { endpointPrefixes: selection.endpointPrefixes }
				: {}),
			...(selection?.toolIds?.length ? { toolIds: selection.toolIds } : {}),
		};
		// An id-linked entry resolves through the batched endpoint, the one
		// path that resolves by id under the aggregate ownership rule.
		const fetchUpstream = async (): Promise<UpstreamAppWithTools> => {
			const controller = new AbortController();
			const options = { signal: controller.signal };
			const request = {
				slug: upstreamSlug,
				...(source.hostOrganizationId
					? { hostOrganizationId: source.hostOrganizationId }
					: {}),
				...selectionInput,
			};
			const pending = source.appId
				? client.apps
						.getBySlugsWithTools(
							{ apps: [{ ...request, appId: source.appId }] },
							options,
						)
						.then(({ results: [result] }) => {
							if (result?.slug !== upstreamSlug)
								throw new Error("Incomplete tool definitions batch");
							return result;
						})
				: client.apps.getBySlugWithTools(request, options);
			return withStepBudget(
				"internal_tool_resolve",
				UPSTREAM_ATTEMPT_TIMEOUT_MS,
				pending,
				upstreamSlug,
			).catch((error: unknown) => {
				controller.abort();
				throw error;
			});
		};
		if (cacheable)
			return await loadInternalTools(
				cacheKey,
				upstreamSlug,
				fetchUpstream,
				ctx,
			);
		return toInternalResolveResult(upstreamSlug, await fetchUpstream());
	} catch (err) {
		log.warn("Aggregate source app resolution failed", {
			event: "aggregate.source_resolution_failed",
			appSlug: upstreamSlug,
			outcome: "unavailable",
			...(err instanceof StepBudgetExceededError
				? { reason: "timeout", step: err.step, budgetMs: err.budgetMs }
				: { reason: "upstream_request_failed" }),
			error: contentFreeMcpException(err),
		});
		return {
			tools: [],
			appId: null,
			upstreamMcpUrl: null,
			connectionLabel: null,
			connectionProviderId: null,
			connectionScope: null,
			connectionScopes: null,
			catalogResources: [],
			catalogResourceTemplates: [],
			catalogPrompts: [],
			forwardedQueryParams: null,
			aggregateApps: [],
			resolutionFailed: true,
		};
	}
}
