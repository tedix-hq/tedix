import { eq } from "drizzle-orm";
import { ModelCatalogConfigSchema } from "@tedix/api-contract/schemas/model-catalog-config";
import type { OrganizationRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import type { DbQueryClient } from "../query-client";
import {
	getActiveSystemPolicy,
	getActiveSystemPolicyDefinition,
} from "./control-plane/system-policy";
import { getOrganizationRunnerPolicy } from "./runner-policy";
import { effectiveProviders } from "@tedix/api-contract/utils/runner-provider-resolution";
import { orderedProviders } from "@tedix/api-contract/utils/runner-provider-order";
import { organizationModelCatalog } from "@tedix/api-contract/utils/runner-providers";
import { organizations } from "../schema-pg/tables/access";

/**
 * The platform's published catalog as published, for validating platform
 * configuration. Chat and runtime callers read {@link getModelCatalogConfig}.
 * A missing or malformed head never restores older model authority.
 */
export async function getPublishedModelCatalog(db: DbQueryClient) {
	const definition = await getActiveSystemPolicyDefinition(db, "model-catalog");
	return parsePublishedCatalog(definition);
}

/**
 * {@link getPublishedModelCatalog} with the publication's version, both from one
 * read so they cannot disagree.
 */
export async function getPublishedModelCatalogRelease(db: DbQueryClient) {
	const head = await getActiveSystemPolicy(db, "model-catalog");
	if (!head) throw new Error("No published model catalog");
	return {
		version: head.version,
		catalog: parsePublishedCatalog(head.definition),
	};
}

/** The catalog in the active published definition; throws without a valid one. */
export function parsePublishedCatalog(
	definition:
		| Awaited<ReturnType<typeof getActiveSystemPolicyDefinition>>
		| undefined,
) {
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
	return { catalog: catalogForRunnerPolicy(catalog, policy), policy };
}

/** The published catalog narrowed to the providers one runner policy enables. */
export function catalogForRunnerPolicy(
	catalog: Awaited<ReturnType<typeof getPublishedModelCatalog>>,
	policy: OrganizationRunnerPolicy | undefined,
) {
	const providers = Object.fromEntries(
		orderedProviders(effectiveProviders(policy), policy?.sourceOrder),
	);
	return organizationModelCatalog(catalog, providers, policy);
}

async function readOrganizationModelMetadata(
	db: DbQueryClient,
	organizationId: string,
) {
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
