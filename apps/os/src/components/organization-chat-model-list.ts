import type { OrganizationChatModelPreferences } from "@tedix/api-contract/schemas/model-catalog-preferences";
import type { ModelCatalogModel } from "@tedix/api-contract/schemas/model-catalog-projection";
import { chatModelFilter } from "@/lib/model-selection";

export const ALL_PROVIDERS = "__all_providers__";
export type ModelPresentations = NonNullable<
	OrganizationChatModelPreferences["presentationByRef"]
>;

/** Chat models people can pick: active in the catalog, whether or not this organization hid them. */
export function managedModels(models: readonly ModelCatalogModel[]) {
	return models.filter(
		(model) =>
			model.lifecycle === "active" &&
			(model.selectable || model.hiddenByOrganization),
	);
}

export function groupVisibleModels(
	ordered: readonly ModelCatalogModel[],
	presentations: ModelPresentations,
	search: string,
	providerFilter: string,
) {
	const providers = [...new Set(ordered.map((model) => model.provider))];
	const matches = chatModelFilter(search);
	const visibleGroups = providers
		.filter(
			(provider) =>
				providerFilter === ALL_PROVIDERS || provider === providerFilter,
		)
		.map((provider) => {
			const providerModels = ordered.filter(
				(model) => model.provider === provider,
			);
			// Reorder controls use each model's position before search is applied.
			const rows = providerModels
				.map((model, position) => ({ model, position }))
				.filter(({ model }) =>
					matches({ ...model, presentation: presentations[model.ref] }),
				);
			return { provider, rows, modelCount: providerModels.length };
		})
		.filter(({ rows }) => rows.length > 0);
	return { providers, visibleGroups };
}

/** Swap a model with its neighbour of the same provider, keeping other providers where they are. */
export function moveWithinProvider(
	models: readonly { ref: string; provider: string }[],
	ref: string,
	direction: -1 | 1,
): string[] {
	const refs = models.map((model) => model.ref);
	const from = models.findIndex((model) => model.ref === ref);
	if (from < 0) return refs;
	const provider = models[from]!.provider;
	let to = from + direction;
	while (to >= 0 && to < models.length && models[to]!.provider !== provider)
		to += direction;
	if (to < 0 || to >= models.length) return refs;
	[refs[from], refs[to]] = [refs[to]!, refs[from]!];
	return refs;
}
