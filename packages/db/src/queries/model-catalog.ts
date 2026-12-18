import { eq } from "drizzle-orm";
import { coreTable } from "../core-store/client";
import { organizations as schemaOrganizations } from "../schema/organizations";
import { ModelCatalogConfigSchema } from "@tedix/api-contract/schemas/model-catalog-config";
import type { DbQueryClient } from "../query-client";
import { getActiveSystemPolicyDefinition } from "./control-plane/system-policy";
import { getOrganizationRunnerPolicy } from "./runner-policy";
import { effectiveProviders } from "@tedix/api-contract/utils/runner-provider-resolution";
import { orderedProviders } from "@tedix/api-contract/utils/runner-provider-order";
import { organizationModelCatalog } from "@tedix/api-contract/utils/runner-providers";

/**
 * The platform's published catalog as published, for validating platform
 * configuration. Chat and runtime callers read {@link getModelCatalogConfig}.
 * A missing or malformed head never restores older model authority.
 */
export async function getPublishedModelCatalog(db: DbQueryClient) {
	const definition = await getActiveSystemPolicyDefinition(db, "model-catalog");
	return ModelCatalogConfigSchema.parse(definition?.modelCatalog);
}

/**
 * The chat models an organization may offer and run: the published catalog
 * narrowed to its enabled providers (runner policy `providers`). Null reads
 * the platform's default providers.
 */
export async function getModelCatalogConfig(
	db: DbQueryClient,
	organizationId: string | null,
) {
	return (await getModelCatalogWithRunnerPolicy(db, organizationId)).catalog;
}

/** Read the projected catalog and the policy that produced it together. */
export async function getModelCatalogWithRunnerPolicy(
	db: DbQueryClient,
	organizationId: string | null,
) {
	const [catalog, policy] = await Promise.all([
		getPublishedModelCatalog(db),
		getOrganizationRunnerPolicy(db, organizationId),
	]);
	const providers = Object.fromEntries(
		orderedProviders(effectiveProviders(policy), policy?.sourceOrder),
	);
	return {
		catalog: organizationModelCatalog(catalog, providers, policy),
		policy,
	};
}

async function readOrganizationModelMetadata(
	db: DbQueryClient,
	organizationId: string,
) {
	const organizations = coreTable(db, schemaOrganizations);
	const [row] = await db
		.select({ metadata: organizations.metadata })
		.from(organizations)
		.where(eq(organizations.id, organizationId))
		.limit(1);
	return row?.metadata;
}

/** The organization's chat model choices; null when it has made none. */
export async function getOrganizationChatModelPreferences(
	db: DbQueryClient,
	organizationId: string,
) {
	return (
		(await readOrganizationModelMetadata(db, organizationId))?.chatModels ??
		null
	);
}

/** The organization's model fallback choice; null when it has made none. */
export async function getOrganizationModelFallback(
	db: DbQueryClient,
	organizationId: string,
) {
	return (
		(await readOrganizationModelMetadata(db, organizationId))?.modelFallback ??
		null
	);
}
