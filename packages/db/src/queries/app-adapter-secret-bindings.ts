/**
 * App Adapter Secret Bindings Query Functions
 *
 * CRUD operations and hydration queries for adapter-secret bindings.
 * Provides batch fetching for efficient hydration of multiple adapters.
 *
 * @module @tedix/db/queries/app-adapter-secret-bindings
 */

import { and, eq, exists, getColumns, sql } from "drizzle-orm";
import type { DbClient } from "../client";
import { coreTable } from "../core-store/client";
import { anyIds } from "../core-store/dialect";
import {
	type AppAdapterSecretBinding,
	appAdapterSecretBindings as schemaAppAdapterSecretBindings,
	type SafeBindingMetadata,
	type SecretScope,
} from "../schema/app-adapter-secret-bindings";
import { appAdapters as schemaAppAdapters } from "../schema/adapters";
import { apps as schemaApps } from "../schema/apps";
import { appSecrets as schemaAppSecrets } from "../schema/app-secrets";
import { organizationSecrets as schemaOrganizationSecrets } from "../schema/organization-secrets";

// =============================================================================
// READ OPERATIONS
// =============================================================================

/** Resolve secret labels inside the authorized app and its organization. */
export async function listBindingsForApp(
	db: DbClient,
	params: { appId: string; organizationId: string; adapterId?: string },
): Promise<SafeBindingMetadata[]> {
	const bindings = coreTable(db, schemaAppAdapterSecretBindings);
	const appSecrets = coreTable(db, schemaAppSecrets);
	const orgSecrets = coreTable(db, schemaOrganizationSecrets);
	// Look up only the selected owner by primary key. The same id may exist in both tables.
	const metadata = (field: "name" | "hint") => {
		const app = db
			.select({ value: appSecrets[field] })
			.from(appSecrets)
			.where(
				and(
					eq(appSecrets.id, bindings.secretId),
					eq(appSecrets.appId, bindings.appId),
				),
			);
		const org = db
			.select({ value: orgSecrets[field] })
			.from(orgSecrets)
			.where(
				and(
					eq(orgSecrets.id, bindings.secretId),
					eq(orgSecrets.organizationId, params.organizationId),
				),
			);
		return sql<string | null>`CASE ${bindings.secretScope}
			WHEN 'app' THEN (${app})
			WHEN 'organization' THEN (${org})
		END`.as(`secret_${field}`);
	};
	return db
		.select({
			...getColumns(bindings),
			secretName: metadata("name"),
			secretHint: metadata("hint"),
		})
		.from(bindings)
		.where(
			and(
				eq(bindings.appId, params.appId),
				params.adapterId !== undefined
					? eq(bindings.adapterId, params.adapterId)
					: undefined,
			),
		);
}

/** Fetch bindings only for the app whose adapters are being hydrated. */
export async function getBindingsBatch(
	db: DbClient,
	appId: string,
	adapterIds: string[],
): Promise<Map<string, AppAdapterSecretBinding[]>> {
	const appAdapterSecretBindings = coreTable(
		db,
		schemaAppAdapterSecretBindings,
	);
	if (adapterIds.length === 0) return new Map();

	// Group by adapter ID
	const map = new Map<string, AppAdapterSecretBinding[]>();
	const bindings = await db
		.select()
		.from(appAdapterSecretBindings)
		.where(
			and(
				eq(appAdapterSecretBindings.appId, appId),
				anyIds(db, appAdapterSecretBindings.adapterId, [
					...new Set(adapterIds),
				]),
			),
		);
	for (const binding of bindings) {
		const existing = map.get(binding.adapterId) || [];
		existing.push(binding);
		map.set(binding.adapterId, existing);
	}

	return map;
}

/** Resolve an opaque binding id through both owners before reading metadata or deleting. */
export async function getBindingScope(
	db: DbClient,
	organizationId: string,
	bindingId: string,
) {
	const bindings = coreTable(db, schemaAppAdapterSecretBindings);
	const apps = coreTable(db, schemaApps);
	const [scope] = await db
		.select({ appId: bindings.appId, adapterId: bindings.adapterId })
		.from(bindings)
		.innerJoin(apps, eq(apps.id, bindings.appId))
		.where(
			and(
				eq(bindings.id, bindingId),
				eq(apps.organizationId, organizationId),
				adapterOwnsBinding(db),
			),
		)
		.limit(1);
	return scope ? { ...scope, organizationId } : undefined;
}

// =============================================================================
// WRITE OPERATIONS
// =============================================================================

/**
 * Set a binding (upsert)
 * Creates new binding or updates existing if config path already bound
 *
 * @param db - Database client
 * @param adapterId - Adapter ID
 * @param appId - App ID (for denormalized queries)
 * @param configPath - Config path in dot notation
 * @param secretId - Secret ID (app_secrets.id or organization_secrets.id)
 * @param secretScope - Secret scope discriminator
 */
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

// =============================================================================
// VALIDATION HELPERS
// =============================================================================

function adapterOwnsBinding(db: DbClient) {
	const bindings = coreTable(db, schemaAppAdapterSecretBindings);
	const adapters = coreTable(db, schemaAppAdapters);
	return exists(
		db
			.select({ id: adapters.id })
			.from(adapters)
			.where(
				and(
					eq(adapters.id, bindings.adapterId),
					eq(adapters.appId, bindings.appId),
				),
			),
	);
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

// =============================================================================
// BATCH FETCH FOR HYDRATION
// =============================================================================

/**
 * Encrypted secret record for batch fetching
 */
export interface EncryptedSecretRecord {
	id: string;
	encryptedValue: string;
}

/**
 * Batch fetch app secrets by IDs (for hydration)
 * Returns encrypted values - caller must decrypt
 *
 * @param db - Database client
 * @param appId - App ID to filter by
 * @param secretIds - Array of secret IDs to fetch
 */
export async function fetchAppSecretsForHydration(
	db: DbClient,
	appId: string,
	secretIds: string[],
): Promise<EncryptedSecretRecord[]> {
	const appSecrets = coreTable(db, schemaAppSecrets);
	if (secretIds.length === 0) return [];

	return db
		.select({ id: appSecrets.id, encryptedValue: appSecrets.encryptedValue })
		.from(appSecrets)
		.where(
			and(
				eq(appSecrets.appId, appId),
				anyIds(db, appSecrets.id, [...new Set(secretIds)]),
			),
		);
}

/**
 * Batch fetch organization secrets by IDs (for hydration)
 * Returns encrypted values - caller must decrypt
 *
 * @param db - Database client
 * @param orgId - Organization ID to filter by
 * @param secretIds - Array of secret IDs to fetch
 */
export async function fetchOrgSecretsForHydration(
	db: DbClient,
	orgId: string,
	secretIds: string[],
): Promise<EncryptedSecretRecord[]> {
	const organizationSecrets = coreTable(db, schemaOrganizationSecrets);
	if (secretIds.length === 0) return [];

	return db
		.select({
			id: organizationSecrets.id,
			encryptedValue: organizationSecrets.encryptedValue,
		})
		.from(organizationSecrets)
		.where(
			and(
				eq(organizationSecrets.organizationId, orgId),
				anyIds(db, organizationSecrets.id, [...new Set(secretIds)]),
			),
		);
}
