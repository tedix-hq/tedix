import { eq } from "drizzle-orm";
import { coreTable } from "../core-store/client";
import { organizations as schemaOrganizations } from "../schema/organizations";
import { ModelCatalogConfigSchema } from "@tedix/api-contract/schemas/model-catalog-config";
import type { DbQueryClient } from "../query-client";
import { getActiveSystemPolicyDefinition } from "./control-plane/system-policy";

/** Fresh trusted publication; a missing or malformed head never restores older model authority. */
export async function getModelCatalogConfig(db: DbQueryClient) {
	const definition = await getActiveSystemPolicyDefinition(db, "model-catalog");
	return ModelCatalogConfigSchema.parse(definition?.modelCatalog);
}

/** The organization's chat model choices; null when it has made none. */
export async function getOrganizationChatModelPreferences(
	db: DbQueryClient,
	organizationId: string,
) {
	const organizations = coreTable(db, schemaOrganizations);
	const [row] = await db
		.select({ metadata: organizations.metadata })
		.from(organizations)
		.where(eq(organizations.id, organizationId))
		.limit(1);
	return row?.metadata?.chatModels ?? null;
}
