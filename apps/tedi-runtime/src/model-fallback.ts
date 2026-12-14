import { coreDb } from "@tedix/db/core-store/scope";
import { getModelCatalogConfig } from "@tedix/db/queries/model-catalog";
import type { CoreStoreEnv } from "@tedix/db/core-store/client";
import {
	payerFallbackPolicy,
	validateCatalogFallback,
	type ModelCatalogConfig,
} from "@tedix/api-contract/schemas/model-catalog-config";

export async function loadTediModelFallback(
	env: CoreStoreEnv & { DB: D1Database },
	tediId: string | undefined,
	catalog?: ModelCatalogConfig,
	organizationId?: string,
) {
	if (!tediId) throw new Error("Model fallback requires a tedi identity");
	// The published catalog fallback is the only source. Organization model
	// routing lives in the versioned model-route capability
	// (`resolveCapability`), never in `organization.metadata.modelFallback` —
	// that unsettable read was removed with Work 2acc5d63.
	const config =
		catalog ??
		(await getModelCatalogConfig(coreDb(env), organizationId ?? null));
	return payerFallbackPolicy(
		validateCatalogFallback(config.fallback, config.entries),
		config,
	);
}
