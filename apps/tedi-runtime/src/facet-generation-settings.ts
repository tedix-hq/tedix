import {
	findCatalogEntry,
	type ModelCatalogEntry,
} from "@tedix/api-contract/schemas/model-catalog";
import {
	ModelGenerationSettingsSchema,
	type ModelGenerationSettings,
} from "@tedix/api-contract/schemas/model-generation";
import type { SelectedConversationModelIdentity } from "./turn-model-attribution";

/** Explicit per-round allowance: reasoning and Code Mode source share output
 * tokens. Omitting it let the provider stop review wakes after 256 tokens.
 * This is a ceiling, not a spend grant; admission and turn limits still apply.
 */
export const FACET_GENERATION_SETTINGS = { maxOutputTokens: 16_000 } as const;

/** A redrive of the same run keeps its admitted experiment settings. */
export function configureFacetGeneration(
	current: { runId: string | null; generation?: ModelGenerationSettings },
	next: { runId: string; generation?: ModelGenerationSettings },
): ModelGenerationSettings {
	return ModelGenerationSettingsSchema.parse(
		current.runId === next.runId
			? (current.generation ?? {})
			: (next.generation ?? {}),
	);
}

/** Reasoning options come from the admitted model catalog. */
export function supportsReasoningNone(
	modelRef: string,
	entries: readonly ModelCatalogEntry[] = [],
): boolean {
	const entry = findCatalogEntry(modelRef, entries);
	return (
		entry?.reasoning === false ||
		entry?.reasoningEfforts?.includes("none") === true
	);
}

/** Resolve against the selected model.
 * Unknown output capacity is not permission to increase it.
 * This response allowance does not change the separate input compaction policy.
 */
export function resolveFacetGeneration(
	model: SelectedConversationModelIdentity,
	profile: ModelGenerationSettings = {},
	override: ModelGenerationSettings = {},
	entries: readonly ModelCatalogEntry[] = [],
) {
	const requested = ModelGenerationSettingsSchema.parse({
		...profile,
		...override,
	});
	const ref =
		model.model === "cloudflare/auto"
			? model.model
			: `${model.provider}/${model.model}`;
	const catalog = findCatalogEntry(ref, entries);
	const outputLimit =
		catalog?.maxOutputTokens ?? FACET_GENERATION_SETTINGS.maxOutputTokens;
	const defaultOutputTokens = FACET_GENERATION_SETTINGS.maxOutputTokens;
	const maxOutputTokens =
		requested.maxOutputTokens ??
		(model.provider === "gateway"
			? Math.min(defaultOutputTokens, outputLimit)
			: defaultOutputTokens);
	if (maxOutputTokens > outputLimit)
		throw new Error(
			`Output allowance exceeds the configured ${outputLimit}-token limit of ${model.provider}/${model.model}`,
		);
	if (
		requested.reasoningEffort === "none" &&
		!supportsReasoningNone(ref, entries)
	) {
		throw new Error(
			`Reasoning effort none is unsupported on ${model.provider}/${model.model}`,
		);
	}
	const isAuto = model.model === "cloudflare/auto";
	const supportsReasoning =
		isAuto ||
		(model.provider === "azure-openai" && catalog?.reasoning === true);
	// "none" asks for no reasoning wire option, which every provider we cannot
	// forward reasoning to already satisfies by sending nothing. Only a positive
	// effort is a request the provider would silently ignore, so only that fails.
	// Direct Workers AI adapters do not expose the effort option.
	if (
		!supportsReasoning &&
		requested.reasoningEffort !== undefined &&
		requested.reasoningEffort !== "none"
	) {
		throw new Error(
			`Explicit reasoning effort is unsupported on ${model.provider}/${model.model}`,
		);
	}
	if (
		requested.reasoningEffort &&
		catalog?.reasoningEfforts &&
		!catalog.reasoningEfforts.includes(requested.reasoningEffort)
	)
		throw new Error(`Reasoning effort is unsupported on ${ref}`);
	const reasoningEffort = supportsReasoning
		? (requested.reasoningEffort ??
			(catalog?.reasoningEfforts?.includes("medium")
				? "medium"
				: catalog?.reasoningEfforts?.[0]) ??
			"medium")
		: null;
	return {
		requested,
		resolved: { ...model, maxOutputTokens, reasoningEffort },
		turnConfig: {
			maxOutputTokens,
			// Provider options carry the configured reasoning budget; generic reasoning is insufficient.
			...(reasoningEffort === null
				? {}
				: {
						providerOptions: {
							[isAuto ? "cloudflareAutoRouter" : "azure"]: { reasoningEffort },
						},
					}),
		},
	};
}
