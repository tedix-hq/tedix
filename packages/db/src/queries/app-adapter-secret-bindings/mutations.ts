import { and, eq } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import {
	type AppAdapterSecretBinding,
	appAdapterSecretBindings as schemaAppAdapterSecretBindings,
	type SecretScope,
} from "../../schema/app-adapter-secret-bindings";
import { apps as schemaApps } from "../../schema/apps";
import { adapterOwnsBinding } from "./reads";

/** Create a binding or update the secret reference for an existing config path. */
export async function setBinding(
	db: DbClient,
	adapterId: string,
	appId: string,
	configPath: string,
	secretId: string,
	secretScope: SecretScope,
): Promise<AppAdapterSecretBinding> {
	const appAdapterSecretBindings = coreTable(
		db,
		schemaAppAdapterSecretBindings,
	);
	const now = new Date().toISOString();

	const [binding] = await db
		.insert(appAdapterSecretBindings)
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
			target: [
				appAdapterSecretBindings.adapterId,
				appAdapterSecretBindings.configPath,
			],
			setWhere: eq(appAdapterSecretBindings.appId, appId),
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
	const bindings = coreTable(db, schemaAppAdapterSecretBindings);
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
	const bindings = coreTable(db, schemaAppAdapterSecretBindings);
	const apps = coreTable(db, schemaApps);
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
