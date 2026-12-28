import { and, eq, exists, getColumns, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { pgTextArray } from "../../core-store/pg-sql";
import { apps } from "../../schema-pg/tables/access";
import { appSecrets } from "../../schema-pg/tables/apps";
import {
	appAdapterSecretBindings as bindings,
	appAdapters as adapters,
} from "../../schema-pg/tables/connections";
import { organizationSecrets } from "../../schema-pg/tables/organizations";
import type { SafeBindingMetadata } from "../../schema/app-adapter-secret-bindings";

type AppAdapterSecretBinding = typeof bindings.$inferSelect;

/** Resolve secret labels inside the authorized app and its organization. */
export async function listBindingsForApp(
	db: DbClient,
	params: { appId: string; organizationId: string; adapterId?: string },
): Promise<SafeBindingMetadata[]> {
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
			.select({ value: organizationSecrets[field] })
			.from(organizationSecrets)
			.where(
				and(
					eq(organizationSecrets.id, bindings.secretId),
					eq(organizationSecrets.organizationId, params.organizationId),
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
	if (adapterIds.length === 0) return new Map();

	// Group by adapter ID
	const map = new Map<string, AppAdapterSecretBinding[]>();
	const rows = await db
		.select()
		.from(bindings)
		.where(
			and(
				eq(bindings.appId, appId),
				sql`${bindings.adapterId} = ANY(${pgTextArray(adapterIds)}::text[])`,
			),
		);
	for (const binding of rows) {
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

/** Check that the adapter and its binding belong to the same app. */
export function adapterOwnsBinding(db: DbClient) {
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
	if (secretIds.length === 0) return [];

	return db
		.select({ id: appSecrets.id, encryptedValue: appSecrets.encryptedValue })
		.from(appSecrets)
		.where(
			and(
				eq(appSecrets.appId, appId),
				sql`${appSecrets.id} = ANY(${pgTextArray(secretIds)}::text[])`,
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
				sql`${organizationSecrets.id} = ANY(${pgTextArray(secretIds)}::text[])`,
			),
		);
}
