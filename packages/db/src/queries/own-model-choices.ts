import { and, eq, inArray, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { ModelCatalogConfigSchema } from "@tedix/api-contract/schemas/model-catalog-config";
import type { OrganizationRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import { orderedProviders } from "@tedix/api-contract/utils/runner-provider-order";
import { effectiveProviders } from "@tedix/api-contract/utils/runner-provider-resolution";
import { organizationModelCatalog } from "@tedix/api-contract/utils/runner-providers";
import type { DbQueryClient } from "../query-client";
import { organizations } from "../schema-pg/tables/access";
import { tedis } from "../schema-pg/tables/tedis";
import { getActiveSystemPolicyDefinition } from "./control-plane/system-policy";

const pinnedModel = sql<string>`${tedis.runtimeOverrides} #>> '{agents,defaults,model,primary}'`;
const defaultModel = sql<string>`${organizations.metadata} #>> '{chatModels,defaultRef}'`;

/** Models the organization's own key or gateway paid for before and not after. */
export async function modelsLeavingOwnProviders(
	db: DbQueryClient,
	before: OrganizationRunnerPolicy | undefined,
	after: OrganizationRunnerPolicy | undefined,
): Promise<string[]> {
	const providers = effectiveProviders(before);
	if (
		!Object.values(providers).some(
			({ enabled, apiKey, gateway }) => enabled && (apiKey || gateway),
		) ||
		JSON.stringify(providers) === JSON.stringify(effectiveProviders(after))
	)
		return [];
	const definition = await getActiveSystemPolicyDefinition(db, "model-catalog");
	const catalog = ModelCatalogConfigSchema.parse(definition?.modelCatalog);
	const own = (policy: OrganizationRunnerPolicy | undefined) =>
		organizationModelCatalog(
			catalog,
			Object.fromEntries(
				orderedProviders(effectiveProviders(policy), policy?.sourceOrder),
			),
			policy,
		).entries.flatMap(({ ref, payer }) => (payer === "tenant" ? [ref] : []));
	const kept = new Set(own(after));
	return own(before).filter((ref) => !kept.has(ref));
}

/**
 * Remember on each tedi and on the organization's chat default that its model
 * ran on the organization's own provider. Tedix may offer the same model with
 * its credits; the mark is what keeps the choice from moving there by itself.
 * Written before the provider goes, while it is still true.
 */
export async function markOwnModelChoices(
	db: DbQueryClient,
	organizationId: string,
	refs: readonly string[],
): Promise<void> {
	if (!refs.length) return;
	const pg = db as unknown as PostgresJsDatabase;
	await pg
		.update(tedis)
		.set({
			runtimeOverrides: sql`jsonb_set(${tedis.runtimeOverrides}, '{agents,defaults,model,ownRef}', ${tedis.runtimeOverrides} #> '{agents,defaults,model,primary}')`,
		})
		.where(
			and(
				eq(tedis.organizationId, organizationId),
				// bound-params: Postgres; the refs are one organization's catalog
				inArray(pinnedModel, [...refs]),
			),
		);
	await pg
		.update(organizations)
		.set({
			metadata: sql`jsonb_set(${organizations.metadata}, '{chatModels,defaultOwnRef}', ${organizations.metadata} #> '{chatModels,defaultRef}')`,
		})
		.where(
			and(
				eq(organizations.id, organizationId),
				// bound-params: Postgres; the refs are one organization's catalog
				inArray(defaultModel, [...refs]),
			),
		);
}

/** Active tedis set to one of these models. */
export async function listTedisOnModels(
	db: DbQueryClient,
	organizationId: string,
	refs: readonly string[],
) {
	if (!refs.length) return [];
	return db
		.select({
			id: tedis.id,
			name: sql<string>`coalesce(${tedis.displayName}, ${tedis.name})`.as(
				"tedi_name",
			),
			ownerUserId: tedis.ownerUserId,
			modelRef: pinnedModel.as("model_ref"),
		})
		.from(tedis)
		.where(
			and(
				eq(tedis.organizationId, organizationId),
				eq(tedis.status, "active"),
				// bound-params: Postgres; the refs are one organization's catalog
				inArray(pinnedModel, [...refs]),
			),
		)
		.limit(200);
}
