import { apiKeys } from "../../schema-pg/tables/connections";
import { eq } from "drizzle-orm";
import type { DbClient } from "../../client";
import {
	type ApiKey,
	type ApiKeyEnvironment,
	type ApiKeyScope,
	generateApiKey,
	hashApiKey,
} from "../../schema/api-keys";
import { getApiKeyById } from "./reads";

/**
 * Create a new API key
 * Returns the raw key (show to user once) and the stored key object
 *
 * @param db - Database client
 * @param data - API key data
 * @returns Object with raw key (show once) and stored key
 */
export async function createApiKey(
	db: DbClient,
	data: {
		organizationId: string;
		name: string;
		description?: string;
		scopes?: ApiKeyScope[];
		environment?: ApiKeyEnvironment;
		ipAllowlist?: string[];
		expiresAt?: string;
		rotationScheduleDays?: number;
		createdBy?: string;
	},
): Promise<{ rawKey: string; apiKey: ApiKey }> {
	const id = crypto.randomUUID();
	const now = new Date().toISOString();
	const environment = data.environment ?? "test";

	// Generate key
	const { key, preview } = generateApiKey(environment);
	const keyHash = await hashApiKey(key);

	await db.insert(apiKeys).values({
		id,
		organizationId: data.organizationId,
		name: data.name,
		description: data.description,
		keyHash,
		keyPreview: preview,
		purpose: "general",
		scopes: data.scopes ?? ["apps:read"],
		environment,
		ipAllowlist: data.ipAllowlist,
		expiresAt: data.expiresAt,
		rotationScheduleDays: data.rotationScheduleDays,
		createdBy: data.createdBy,
		createdAt: now,
		updatedAt: now,
	});

	const created = await getApiKeyById(db, id);
	if (!created) {
		throw new Error(`Failed to create API key: ${id}`);
	}

	return { rawKey: key, apiKey: created };
}

/**
 * Revoke an API key
 * Note: This only updates the stored status. Caller is responsible for deleting Descope M2M client.
 *
 * @param db - Database client
 * @param id - API key ID
 * @param revokedBy - Descope user ID who revoked
 * @param reason - Optional reason for revocation
 */
export async function revokeApiKey(
	db: DbClient,
	id: string,
	revokedBy?: string,
	reason?: string,
): Promise<ApiKey> {
	const now = new Date().toISOString();

	const [updated] = await db
		.update(apiKeys)
		.set({
			status: "revoked",
			revokedAt: now,
			revokedBy,
			revokeReason: reason,
			updatedAt: now,
		})
		.where(eq(apiKeys.id, id))
		.returning();

	if (!updated) {
		throw new Error(`API key not found: ${id}`);
	}
	return updated;
}

/**
 * Delete an API key (hard delete)
 * Consider revokeApiKey for audit trail
 * Note: This only deletes the stored key. Caller is responsible for deleting Descope M2M client.
 *
 * @param db - Database client
 * @param id - API key ID
 */
export async function deleteApiKey(db: DbClient, id: string): Promise<void> {
	await db.delete(apiKeys).where(eq(apiKeys.id, id));
}

/**
 * Rotate an API key
 * General keys retain a 24-hour grace period; bootstrap credentials have none.
 *
 * @param db - Database client
 * @param id - API key ID
 * @returns Object with new raw key (show once) and updated key record
 */
export async function rotateApiKey(
	db: DbClient,
	id: string,
	options: { grace?: boolean } = {},
): Promise<{ rawKey: string; apiKey: ApiKey }> {
	const existing = await getApiKeyById(db, id);
	if (!existing) {
		throw new Error(`API key not found: ${id}`);
	}

	if (existing.status !== "active") {
		throw new Error(`Cannot rotate a ${existing.status} API key`);
	}

	const environment = (existing.environment ?? "test") as ApiKeyEnvironment;
	const { key, preview } = generateApiKey(environment);
	const newKeyHash = await hashApiKey(key);

	const now = new Date();
	const gracePeriodEnd = new Date(now.getTime() + 24 * 60 * 60 * 1000);
	const grace = options.grace !== false;

	const [updated] = await db
		.update(apiKeys)
		.set({
			keyHash: newKeyHash,
			keyPreview: preview,
			previousKeyHash: grace ? existing.keyHash : null,
			previousKeyExpiresAt: grace ? gracePeriodEnd.toISOString() : null,
			rotatedAt: now.toISOString(),
			updatedAt: now.toISOString(),
		})
		.where(eq(apiKeys.id, id))
		.returning();

	if (!updated) {
		throw new Error(`Failed to rotate API key: ${id}`);
	}

	return { rawKey: key, apiKey: updated };
}
