/**
 * Organization Secrets Query Functions
 * CRUD operations for encrypted customer API keys and credentials
 */

import { coreTable } from "../core-store/client";
import { and, eq } from "drizzle-orm";
import type { DbClient } from "../client";
import {
	type NewOrganizationSecret,
	type OrganizationSecret,
	organizationSecrets as d1OrganizationSecrets,
} from "../schema/organization-secrets";

// =============================================================================
// LIST / GET QUERIES
// =============================================================================

/**
 * List all secrets for an organization (metadata only, no encrypted values)
 * Safe to return to operator UIs - does not include actual secret values
 */
export async function listOrgSecrets(
	db: DbClient,
	organizationId: string,
): Promise<
	Array<{
		id: string;
		name: string;
		hint: string | null;
		keyVersion: number;
		createdBy: string | null;
		createdAt: string;
		updatedAt: string;
	}>
> {
	const organizationSecrets = coreTable(db, d1OrganizationSecrets);
	const results = await db
		.select({
			id: organizationSecrets.id,
			name: organizationSecrets.name,
			hint: organizationSecrets.hint,
			keyVersion: organizationSecrets.keyVersion,
			createdBy: organizationSecrets.createdBy,
			createdAt: organizationSecrets.createdAt,
			updatedAt: organizationSecrets.updatedAt,
		})
		.from(organizationSecrets)
		.where(eq(organizationSecrets.organizationId, organizationId));

	return results;
}

/**
 * Get a secret by organization ID and name
 * Returns full record including encrypted_value for decryption
 */
export async function getOrgSecret(
	db: DbClient,
	organizationId: string,
	name: string,
): Promise<OrganizationSecret | undefined> {
	return db.query.organizationSecrets.findFirst({
		where: { organizationId, name },
	});
}

/**
 * Get a secret by organization ID and secret ID
 * Returns full record including encrypted_value
 */
export async function getOrgSecretById(
	db: DbClient,
	organizationId: string,
	secretId: string,
): Promise<OrganizationSecret | undefined> {
	return db.query.organizationSecrets.findFirst({
		where: { organizationId, id: secretId },
	});
}

// =============================================================================
// CREATE / UPDATE / DELETE
// =============================================================================

/**
 * Create a new secret
 * Note: encrypted_value should already be encrypted before calling this
 */
export async function createOrgSecret(
	db: DbClient,
	data: Omit<NewOrganizationSecret, "id" | "createdAt" | "updatedAt">,
): Promise<OrganizationSecret> {
	const organizationSecrets = coreTable(db, d1OrganizationSecrets);
	const id = crypto.randomUUID();
	const now = new Date().toISOString();

	const [created] = await db
		.insert(organizationSecrets)
		.values({
			id,
			...data,
			createdAt: now,
			updatedAt: now,
		})
		.returning();
	if (!created) {
		throw new Error("Failed to create organization secret");
	}

	return created;
}

/**
 * Update a secret (for rotation - new encrypted value)
 */
export async function updateOrgSecret(
	db: DbClient,
	organizationId: string,
	secretId: string,
	updates: {
		encryptedValue?: string;
		hint?: string;
		keyVersion?: number;
	},
): Promise<OrganizationSecret | undefined> {
	const organizationSecrets = coreTable(db, d1OrganizationSecrets);
	const [updated] = await db
		.update(organizationSecrets)
		.set({
			...updates,
			updatedAt: new Date().toISOString(),
		})
		.where(
			and(
				eq(organizationSecrets.organizationId, organizationId),
				eq(organizationSecrets.id, secretId),
			),
		)
		.returning();

	return updated;
}

/**
 * Delete a secret
 */
export async function deleteOrgSecret(
	db: DbClient,
	organizationId: string,
	secretId: string,
): Promise<boolean> {
	const organizationSecrets = coreTable(db, d1OrganizationSecrets);
	const [deleted] = await db
		.delete(organizationSecrets)
		.where(
			and(
				eq(organizationSecrets.organizationId, organizationId),
				eq(organizationSecrets.id, secretId),
			),
		)
		.returning({ id: organizationSecrets.id });

	return deleted !== undefined;
}
