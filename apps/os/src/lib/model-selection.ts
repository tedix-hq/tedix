import { runsOnOwnAi } from "@tedix/api-contract/schemas/model-fallback";
import { isLocalSession } from "./local-inference";
import type { ModelCatalogModel } from "@tedix/api-contract/schemas/model-catalog-projection";

type PickerModel = Pick<ModelCatalogModel, "allowed" | "ref" | "selectable">;

const PROVIDER_NAMES: Record<string, string> = {
	"azure-openai": "Azure OpenAI",
	"aws-bedrock": "Amazon Bedrock",
	"workers-ai": "Workers AI",
	cloudflare: "Cloudflare",
	anthropic: "Anthropic",
	openai: "OpenAI",
	"google-vertex": "Google Vertex",
	google: "Google Gemini",
	gateway: "Gateway",
	"local-openai": "On this computer",
};

export function chatProviderName(provider: string) {
	return PROVIDER_NAMES[provider] ?? provider;
}

/** Match all search terms, even when they refer to different parts of a model. */
export function modelSearch(query: string) {
	const words = query.toLowerCase().split(/\s+/).filter(Boolean);
	return (...fields: (string | undefined)[]) => {
		if (!words.length) return true;
		const text = fields.join(" ").toLowerCase();
		return words.every((word) => text.includes(word));
	};
}

export function chatModelFilter(query: string) {
	const matches = modelSearch(query);
	return (
		model: Pick<
			ModelCatalogModel,
			"ref" | "label" | "modelId" | "presentation" | "modelsDev"
		> &
			Partial<Pick<ModelCatalogModel, "provider">>,
	) => {
		return matches(
			model.ref,
			model.label,
			model.modelId,
			model.provider && chatProviderName(model.provider),
			model.modelsDev?.provider,
			model.modelsDev?.modelId,
			model.presentation?.displayName,
			model.presentation?.note,
		);
	};
}

/** What answering with this model costs whom, for a list that shows one line. */
export function modelPayerLabel(
	model: Pick<ModelCatalogModel, "ref" | "payer">,
): string {
	if (isLocalSession()) return "workspace model";
	return runsOnOwnAi(model.ref, model) ? "your own AI" : "uses Tedix credits";
}

/** Models whose catalog lifecycle still permits a new selection. */
export function modelsForNewSelection<T extends PickerModel>(
	models: readonly T[],
): T[] {
	return models.filter((model) => model.selectable);
}

/**
 * Resolve the initial composer/create choice without turning catalog lifecycle
 * into an authorization rule. An existing routed ref may be superseded and is
 * therefore preserved when it remains allowed; fallback defaults must be both
 * allowed and selectable.
 */
export function initialModelRef(
	models: readonly PickerModel[],
	routedRef: string | null | undefined,
): string | null {
	const routed = models.find(
		(model) => model.ref === routedRef && model.allowed,
	);
	if (routed) return routed.ref;
	return models.find((model) => model.allowed && model.selectable)?.ref ?? null;
}

/**
 * Settings hide superseded refs from new choices but retain the current stored
 * ref as a disabled option so the operator can see what will keep resolving.
 */
export function modelsForSettings<T extends PickerModel>(
	models: readonly T[],
	currentRef: string,
): T[] {
	return models.filter((model) => model.selectable || model.ref === currentRef);
}
