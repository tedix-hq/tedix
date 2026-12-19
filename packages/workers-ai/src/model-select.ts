import {
	adaptiveRoutingEligible,
	CLOUDFLARE_AUTO_MODEL_REF,
	findCatalogEntry,
	type ModelCatalogEntry,
	type AdaptiveRoutingContext,
	parseModelRef,
} from "@tedix/api-contract/schemas/model-catalog";

/**
 * Resolve the Workers AI model id for a turn: a valid `workers-ai/<slug>`
 * catalog ref (the per-role model slot) selects that model id; anything else
 * (absent, malformed, non-catalog, or a non-workers-ai provider) falls back to
 * the caller's default.
 */
export function selectWorkersAiModel(
	defaultModel: string,
	modelRef?: string | null,
	catalog: readonly ModelCatalogEntry[] = [],
): string {
	if (!modelRef) return defaultModel;
	const parsed = parseModelRef(modelRef);
	if (
		parsed?.provider === "workers-ai" &&
		findCatalogEntry(modelRef, catalog)
	) {
		return parsed.modelId;
	}
	return defaultModel;
}

export function cloudflareAutoRouterEligible(
	modelRef: string | null | undefined,
	context: AdaptiveRoutingContext | null | undefined,
): boolean {
	return (
		modelRef === CLOUDFLARE_AUTO_MODEL_REF && adaptiveRoutingEligible(context)
	);
}
