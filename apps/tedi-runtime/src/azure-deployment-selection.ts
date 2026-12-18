import {
	buildModelRef,
	type ModelOverride,
	type ModelCatalogEntry,
	resolveModelSelection,
} from "@tedix/api-contract/schemas/model-catalog";
import { catalogProviders } from "@tedix/api-contract/utils/runner-providers";
import type { AzureChatEnv } from "./llm";

/** Only a valid, allowlisted Azure override may change the deployment. */
export function selectAzureDeployment(
	env: Pick<AzureChatEnv, "AZURE_CHAT_DEPLOYMENT">,
	override?: ModelOverride | { modelRef?: unknown } | null,
	catalog: readonly ModelCatalogEntry[] = [],
): string {
	if (!override) return env.AZURE_CHAT_DEPLOYMENT;
	const selection = resolveModelSelection({
		defaultRef: buildModelRef("azure-openai", env.AZURE_CHAT_DEPLOYMENT),
		override,
		availableProviders: catalogProviders({ entries: catalog }),
		catalog,
	});
	if (
		selection?.source === "override" &&
		selection.provider === "azure-openai"
	) {
		return selection.modelId;
	}
	// Preserve the configured deployment verbatim; the catalog parser trims it.
	return env.AZURE_CHAT_DEPLOYMENT;
}
