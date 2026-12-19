import { and, asc, eq, isNull, lt, or, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { coreStore } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { apiKeys, apiKeyUsageReceipts } from "../../schema/api-keys";
import { chunkForBoundParams } from "../../utils/batch";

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
