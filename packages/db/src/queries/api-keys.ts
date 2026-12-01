/**
 * API Key Query Helpers
 * Database queries for API key management
 *
 * API keys are organization-scoped and can have different environments and scopes.
 * Keys are hashed for security - the raw key is only shown once at creation.
 */

import { readIdentityRoutingValue } from "../identity-routing-cache";
import { and, asc, eq, getColumns, isNull, lt, or, sql } from "drizzle-orm";
import type { DbClient } from "../client";
import { coreTable } from "../core-store/client";
import { coreStore } from "../core-store/dialect";
import type { DbQueryClient } from "../query-client";
import type {
	ApiKey,
	ApiKeyEnvironment,
	ApiKeyMetadata,
	ApiKeyScope,
	ApiKeyStatus,
} from "../schema/api-keys";
import {
	apiKeys,
	apiKeyUsageReceipts,
	generateApiKey,
	hashApiKey,
} from "../schema/api-keys";
import { chunkForBoundParams } from "../utils/batch";

// ============================================================================
// Read Operations
// ============================================================================

/**
 * Get API key by ID
 *
 * @param db - Database client
 * @param id - API key ID
 */
export async function getApiKeyById(
	db: DbClient,
	id: string,
): Promise<ApiKey | undefined> {
	return db.query.apiKeys.findFirst({ where: { id } });
}

/**
 * The key row without its metadata, for authorization checks (status, owner,
 * expiry, scopes, environment). Keeps hot paths off a column that grows with
 * usage details and was once corrupted into a self-growing blob.
 */
export async function getApiKeyAuthorityById(
	db: DbClient,
	id: string,
): Promise<Omit<ApiKey, "metadata"> | undefined> {
	return readIdentityRoutingValue(db, ["api-key-id", id], async () => {
		return db.query.apiKeys.findFirst({
			where: { id },
			columns: { metadata: false },
		});
	});
}

/**
 * Get API key by hash
 * Used for authenticating requests
 *
 * @param db - Database client
 * @param keyHash - SHA-256 hash of the API key
 */
export async function getApiKeyByHash(
	db: DbClient,
	keyHash: string,
): Promise<Omit<ApiKey, "metadata"> | undefined> {
	return readIdentityRoutingValue(db, ["api-key-hash", keyHash], async () => {
		// Authentication never reads metadata; leaving it out keeps every API-key
		// request off a column that can grow (usage details) or was corrupted.
		return db.query.apiKeys.findFirst({
			where: { keyHash },
			columns: { metadata: false },
		});
	});
}

/**
 * Keys written before ids became UUIDs carry another id format. The list
 * surface only admits rows in the stored UUID shape so `keyId` actions stay
 * contract-valid, and the check must live in the shared WHERE — not a
 * caller-side filter — so paged rows and `total` always agree. D1 rejects
 * LIKE/GLOB patterns over 50 bytes, so the shape is spelled as short
 * positional checks equivalent to the v1-v5 UUID pattern. Postgres uses the
 * same pattern as one regular expression.
 */
function apiKeyUuidId(db: object) {
	if (coreStore(db) === "postgres")
		return sql`lower(${apiKeys.id}) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'`;
	return and(
		sql`lower(${apiKeys.id}) GLOB '????????-????-????-????-????????????'`,
		sql`lower(${apiKeys.id}) NOT GLOB '*[^0-9a-f-]*'`,
		sql`length(replace(${apiKeys.id}, '-', '')) = 32`,
		sql`substr(lower(${apiKeys.id}), 15, 1) BETWEEN '1' AND '5'`,
		sql`substr(lower(${apiKeys.id}), 20, 1) IN ('8', '9', 'a', 'b')`,
	);
}

export interface ListApiKeysPageOptions {
	status?: ApiKeyStatus;
	environment?: ApiKeyEnvironment;
	limit?: number;
	offset?: number;
}

export interface ListApiKeysPageResult {
	data: ApiKey[];
	/** Exact `COUNT(*)` over the filtered set — never a page size. */
	total: number;
}

/**
 * One page of an organization's API keys with an exact count.
 *
 * @param db - Database client
 * @param organizationId - Organization ID
 * @param opts - Filter options
 */
export async function listApiKeysPage(
	db: DbQueryClient,
	organizationId: string,
	opts?: ListApiKeysPageOptions,
): Promise<ListApiKeysPageResult> {
	const where = and(
		eq(apiKeys.organizationId, organizationId),
		opts?.status ? eq(apiKeys.status, opts.status) : undefined,
		opts?.environment ? eq(apiKeys.environment, opts.environment) : undefined,
		apiKeyUuidId(db),
	);
	const limit = opts?.limit ?? 50;
	const offset = opts?.offset ?? 0;
	const rows = await db
		.select()
		.from(apiKeys)
		.where(where)
		.orderBy(sql`${apiKeys.createdAt} DESC`, sql`${apiKeys.id} DESC`)
		.limit(limit)
		.offset(offset);
	const [counted] = await db
		.select({ total: sql<number>`count(*)` })
		.from(apiKeys)
		.where(where);
	return { data: rows, total: Number(counted?.total ?? 0) };
}

// ============================================================================
// Write Operations
// ============================================================================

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
 * Note: This only updates D1 status. Caller is responsible for deleting Descope M2M client.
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
 * Note: This only deletes from D1. Caller is responsible for deleting Descope M2M client.
 *
 * @param db - Database client
 * @param id - API key ID
 */
export async function deleteApiKey(db: DbClient, id: string): Promise<void> {
	await db.delete(apiKeys).where(eq(apiKeys.id, id));
}

// ============================================================================
// Rotation
// ============================================================================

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

/**
 * Find API key by its previous (rotated) key hash
 * Only returns if the previous key hasn't expired its grace period
 *
 * @param db - Database client
 * @param keyHash - SHA-256 hash of the previous API key
 */
export async function getApiKeyByPreviousHash(
	db: DbClient,
	keyHash: string,
): Promise<Omit<ApiKey, "metadata"> | undefined> {
	return readIdentityRoutingValue(
		db,
		["api-key-previous-hash", keyHash],
		async () => {
			const now = new Date().toISOString();
			const keys = coreTable(db, apiKeys);
			const { metadata: _metadata, ...columns } = getColumns(keys);
			const [result] = await db
				.select(columns)
				.from(keys)
				.where(
					and(
						eq(keys.previousKeyHash, keyHash),
						eq(keys.status, "active"),
						sql`${keys.previousKeyExpiresAt} IS NOT NULL`,
						sql`${keys.previousKeyExpiresAt} > ${now}`,
					),
				)
				.limit(1);
			return result;
		},
		(value) =>
			value?.previousKeyExpiresAt ? Date.parse(value.previousKeyExpiresAt) : 0,
	);
}

/**
 * Get API keys that are approaching expiry or overdue for rotation
 * Returns keys expiring within `withinDays` days, or keys overdue for rotation
 * based on their `rotationScheduleDays` setting.
 *
 * @param db - Database client
 * @param organizationId - Organization ID
 * @param withinDays - Number of days to look ahead for expiry (default: 7)
 */
export async function getExpiringKeys(
	db: DbClient,
	organizationId: string,
	withinDays = 7,
): Promise<Array<ApiKey & { warningType: "expiring" | "rotation_overdue" }>> {
	const now = new Date();
	const futureDate = new Date(now.getTime() + withinDays * 24 * 60 * 60 * 1000);

	// Get active keys for this org
	const activeKeys = await db
		.select()
		.from(apiKeys)
		.where(
			and(
				eq(apiKeys.organizationId, organizationId),
				eq(apiKeys.status, "active"),
			),
		);

	const results: Array<
		ApiKey & { warningType: "expiring" | "rotation_overdue" }
	> = [];

	for (const key of activeKeys) {
		// Check expiry
		if (key.expiresAt) {
			const expiresAt = new Date(key.expiresAt);
			if (expiresAt <= futureDate) {
				results.push({ ...key, warningType: "expiring" });
				continue;
			}
		}

		// Check rotation schedule
		if (key.rotationScheduleDays) {
			const lastRotated = key.rotatedAt
				? new Date(key.rotatedAt)
				: new Date(key.createdAt ?? now.toISOString());
			const nextRotation = new Date(
				lastRotated.getTime() + key.rotationScheduleDays * 24 * 60 * 60 * 1000,
			);
			if (nextRotation <= futureDate) {
				results.push({ ...key, warningType: "rotation_overdue" });
			}
		}
	}

	return results;
}

// ============================================================================
// Usage Tracking
// ============================================================================

// Keep receipts longer than the source queue's 14-day maximum retention.
const API_KEY_USAGE_RECEIPT_TTL_MS = 30 * 24 * 60 * 60_000;

interface ApiKeyUsageObservation {
	id: string;
	observedAt: string;
	userAgent?: string;
	ipAddress?: string;
}

export async function recordApiKeyUsageBatch(
	db: DbQueryClient,
	key: { id: string; organizationId: string },
	observations: readonly ApiKeyUsageObservation[],
	now = new Date(),
): Promise<void> {
	const cutoff = new Date(
		now.getTime() - API_KEY_USAGE_RECEIPT_TTL_MS,
	).toISOString();
	const recent = observations.filter((item) => item.observedAt >= cutoff);
	const keys = coreTable(db, apiKeys);
	const receipts = coreTable(db, apiKeyUsageReceipts);
	// Three parameters per receipt, under D1's 100-parameter limit.
	for (const batch of chunkForBoundParams(recent, 30)) {
		const latest = batch.reduce((a, b) =>
			a.observedAt >= b.observedAt ? a : b,
		);
		const batchId = crypto.randomUUID();
		const requests = sql`(SELECT count(*) FROM ${receipts} WHERE ${receipts.batchId} = ${batchId})`;
		const newer = or(
			isNull(keys.lastUsedAt),
			lt(keys.lastUsedAt, latest.observedAt),
		);
		const usage = {
			...(latest.userAgent && { lastUserAgent: latest.userAgent }),
			...(latest.ipAddress && { lastIpAddress: latest.ipAddress }),
		};
		// Guard against historical double-encoded or oversized Postgres metadata.
		const merged =
			coreStore(db) === "postgres"
				? sql`(CASE WHEN jsonb_typeof(${keys.metadata}) = 'object' AND pg_column_size(${keys.metadata}) < 8192 THEN ${keys.metadata} ELSE '{}'::jsonb END) || ${JSON.stringify(usage)}::text::jsonb`
				: sql`json_patch(coalesce(${keys.metadata}, '{}'), ${JSON.stringify(usage)})`;
		// Both statements commit together. Only IDs first seen by this batch
		// increment the counters, even after an ambiguous acknowledgement.
		await db.batch([
			db
				.insert(receipts)
				.values(
					batch
						.sort((a, b) => a.id.localeCompare(b.id))
						.map(({ id, observedAt }) => ({ id, observedAt, batchId })),
				)
				.onConflictDoNothing({ target: receipts.id }),
			db
				.update(keys)
				.set({
					lastUsedAt: sql`CASE WHEN ${newer} THEN ${latest.observedAt} ELSE ${keys.lastUsedAt} END`,
					updatedAt: sql`CASE WHEN ${keys.updatedAt} IS NULL OR ${keys.updatedAt} < ${latest.observedAt} THEN ${latest.observedAt} ELSE ${keys.updatedAt} END`,
					requestsThisMonth: sql`coalesce(${keys.requestsThisMonth}, 0) + ${requests}`,
					totalRequests: sql`coalesce(${keys.totalRequests}, 0) + ${requests}`,
					...(Object.keys(usage).length > 0 && {
						metadata: sql`CASE WHEN ${newer} THEN ${merged} ELSE ${keys.metadata} END`,
					}),
				})
				.where(
					and(
						eq(keys.id, key.id),
						eq(keys.organizationId, key.organizationId),
						sql`${requests} > 0`,
					),
				),
		]);
	}
}

export async function pruneApiKeyUsageReceipts(db: DbQueryClient, now: Date) {
	const receipts = coreTable(db, apiKeyUsageReceipts);
	const cutoff = new Date(
		now.getTime() - API_KEY_USAGE_RECEIPT_TTL_MS,
	).toISOString();
	const result = await db
		.delete(receipts)
		.where(sql`${receipts.id} IN (
		${db
			.select({ id: receipts.id })
			.from(receipts)
			.where(lt(receipts.observedAt, cutoff))
			.orderBy(asc(receipts.observedAt))
			.limit(1_000)}
	)`)
		.returning({ id: receipts.id });
	return result.length;
}
