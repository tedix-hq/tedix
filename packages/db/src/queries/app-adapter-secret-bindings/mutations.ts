import { and, eq } from "drizzle-orm";
import type { DbClient } from "../../client";
import { apps } from "../../schema-pg/tables/access";
import { appAdapterSecretBindings as bindings } from "../../schema-pg/tables/connections";
import type { SecretScope } from "../../schema/app-adapter-secret-bindings";
import { adapterOwnsBinding } from "./reads";

type AppAdapterSecretBinding = typeof bindings.$inferSelect;

/** Create a binding or update the secret reference for an existing config path. */
export async function setBinding(
	db: DbClient,
	adapterId: string,
	appId: string,
	configPath: string,
	secretId: string,
	secretScope: SecretScope,
): Promise<AppAdapterSecretBinding> {
	const now = new Date().toISOString();

	const [binding] = await db
		.insert(bindings)
		.values({
			id: crypto.randomUUID(),
			adapterId,
			appId,
			configPath,
			secretId,
			secretScope,
			createdAt: now,
			updatedAt: now,
		})
		.onConflictDoUpdate({
			target: [bindings.adapterId, bindings.configPath],
			setWhere: eq(bindings.appId, appId),
			set: { secretId, secretScope, updatedAt: now },
		})
		.returning();

	if (!binding) {
		throw new Error(`Failed to set binding: ${adapterId}/${configPath}`);
	}
	return binding;
}

/** Remove only the binding belonging to the adapter and app that were authorized. */
export async function deleteBinding(
	db: DbClient,
	params: { appId: string; adapterId: string } & (
		| { bindingId: string }
		| { configPath: string }
	),
) {
	const [deleted] = await db
		.delete(bindings)
		.where(
			and(
				eq(bindings.appId, params.appId),
				eq(bindings.adapterId, params.adapterId),
				"bindingId" in params
					? eq(bindings.id, params.bindingId)
					: eq(bindings.configPath, params.configPath),
			),
		)
		.returning({
			id: bindings.id,
			adapterId: bindings.adapterId,
			configPath: bindings.configPath,
			secretScope: bindings.secretScope,
			secretId: bindings.secretId,
		});
	return deleted;
}

/** List usage only through adapters belonging to the authorized secret owner. */
export async function listAdaptersUsingSecret(
	db: DbClient,
	params: { organizationId: string; secretId: string } & (
		| { secretScope: "app"; appId: string }
		| { secretScope: "organization" }
	),
): Promise<string[]> {
	const results = await db
		.selectDistinct({ adapterId: bindings.adapterId })
		.from(bindings)
		.innerJoin(
			apps,
			and(
				eq(apps.id, bindings.appId),
				eq(apps.organizationId, params.organizationId),
			),
		)
		.where(
			and(
				eq(bindings.secretId, params.secretId),
				eq(bindings.secretScope, params.secretScope),
				adapterOwnsBinding(db),
				params.secretScope === "app"
					? eq(bindings.appId, params.appId)
					: undefined,
			),
		);
	return results.map((r) => r.adapterId);
}

/** Hydrate from the same snapshot used to inject each binding. */
export function getUniqueSecretIds(
	bindings: ReadonlyMap<string, AppAdapterSecretBinding[]>,
) {
	const appSecretIds = new Set<string>();
	const orgSecretIds = new Set<string>();
	for (const rows of bindings.values()) {
		for (const { secretScope, secretId } of rows) {
			if (secretScope === "app") appSecretIds.add(secretId);
			else if (secretScope === "organization") orgSecretIds.add(secretId);
		}
	}
	return { appSecretIds: [...appSecretIds], orgSecretIds: [...orgSecretIds] };
}
