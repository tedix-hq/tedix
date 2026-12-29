import { and, eq, getColumns, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { apiKeys } from "../../schema-pg/tables/connections";
import { readIdentityRoutingValue } from "../../identity-routing-cache";
import type { DbQueryClient } from "../../query-client";
import {
	type ApiKey,
	type ApiKeyEnvironment,
	type ApiKeyStatus,
} from "../../schema/api-keys";

export async function getApiKeyById(
	db: DbClient,
	id: string,
): Promise<ApiKey | undefined> {
	return db.query.apiKeys.findFirst({ where: { id } });
}

/** Keep authorization reads off the metadata column, which can grow with usage. */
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

/** Find an API key by its SHA-256 hash for authentication. */
export async function getApiKeyByHash(
	db: DbClient,
	keyHash: string,
): Promise<Omit<ApiKey, "metadata"> | undefined> {
	return readIdentityRoutingValue(db, ["api-key-hash", keyHash], async () => {
		return db.query.apiKeys.findFirst({
			where: { keyHash },
			columns: { metadata: false },
		});
	});
}

/** Find an active key by its previous hash during the rotation grace period. */
export async function getApiKeyByPreviousHash(
	db: DbClient,
	keyHash: string,
): Promise<Omit<ApiKey, "metadata"> | undefined> {
	return readIdentityRoutingValue(
		db,
		["api-key-previous-hash", keyHash],
		async () => {
			const now = new Date().toISOString();
			const { metadata: _metadata, ...columns } = getColumns(apiKeys);
			const [result] = await db
				.select(columns)
				.from(apiKeys)
				.where(
					and(
						eq(apiKeys.previousKeyHash, keyHash),
						eq(apiKeys.status, "active"),
						sql`${apiKeys.previousKeyExpiresAt} IS NOT NULL`,
						sql`${apiKeys.previousKeyExpiresAt} > ${now}`,
					),
				)
				.limit(1);
			return result;
		},
		{
			valueExpiresAt: (value) =>
				value?.previousKeyExpiresAt
					? Date.parse(value.previousKeyExpiresAt)
					: 0,
		},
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

/** One page of an organization's API keys with an exact count. */
export async function listApiKeysPage(
	db: DbQueryClient,
	organizationId: string,
	opts?: ListApiKeysPageOptions,
): Promise<ListApiKeysPageResult> {
	const where = and(
		eq(apiKeys.organizationId, organizationId),
		opts?.status ? eq(apiKeys.status, opts.status) : undefined,
		opts?.environment ? eq(apiKeys.environment, opts.environment) : undefined,
		sql`lower(${apiKeys.id}) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'`,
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

/** Find active keys approaching expiry or overdue for scheduled rotation. */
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
