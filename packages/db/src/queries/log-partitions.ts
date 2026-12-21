import { getD1BindingKey } from "../d1-binding-key";
import { logPartition } from "../schema/logs-db";
import {
	LOGS_ORGANIZATION_TABLES,
	logDeletionFences,
	logDeletedSkillRuns,
} from "../schema/logs-db";
import { skillRunArtifacts } from "../schema/cognitive";
import { eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import {
	invalidateD1InvocationRead,
	memoizeD1InvocationRead,
} from "../d1-invocation-read";

export async function fenceOrganizationLogPartition(
	db: DbQueryClient,
	organizationId: string,
	runIds: readonly string[],
) {
	await db
		.insert(logDeletionFences)
		.values({ organizationId, startedAt: new Date().toISOString() })
		.onConflictDoNothing();
	for (let offset = 0; offset < runIds.length; offset += 40) {
		await db
			.insert(logDeletedSkillRuns)
			.values(
				runIds
					.slice(offset, offset + 40)
					.map((runId) => ({ runId, organizationId })),
			)
			.onConflictDoNothing();
	}
}

export async function deleteOrganizationLogPartition(
	db: DbQueryClient,
	organizationId: string,
) {
	for (const { table, column } of LOGS_ORGANIZATION_TABLES) {
		for (;;) {
			const rowid = sql<number>`rowid`;
			const result = await db
				.delete(table)
				.where(
					// bound-params: SQL subquery; only organizationId is bound, independent of row count.
					inArray(
						rowid,
						db
							.select({ rowid })
							.from(table)
							.where(eq(column, organizationId))
							.limit(500),
					),
				)
				.run();
			if (typeof result.meta.changes !== "number")
				throw new Error("Logs deletion did not report its affected rows");
			if (result.meta.changes < 500) break;
		}
	}
	await db
		.delete(skillRunArtifacts)
		.where(
			sql`${skillRunArtifacts.runId} in (select ${logDeletedSkillRuns.runId} from ${logDeletedSkillRuns} where ${eq(logDeletedSkillRuns.organizationId, organizationId)})`,
		);
}

type LogPartitionRow = typeof logPartition.$inferSelect;

const partitionCache = new WeakMap<
	object,
	{ expiresAt: number; row: LogPartitionRow | null }
>();
const partitionReadKey = "log_partition";
const SEALED_MISS_LIMIT = 200;
/** Point lookups a sealed partition answered with no row, by directory row. */
const sealedMisses = new WeakMap<
	object,
	{ partitionId: string; keys: Set<string> }
>();

function isValidLogPartition(partition: LogPartitionRow) {
	return (
		["active", "sealed"].includes(partition.state) &&
		Number.isFinite(Date.parse(partition.fromTs)) &&
		(partition.state === "active"
			? partition.toTs === null
			: partition.toTs !== null &&
				Number.isFinite(Date.parse(partition.toTs)) &&
				Date.parse(partition.toTs) >= Date.parse(partition.fromTs))
	);
}

const historicalBinding = /^LOGS_DB_\d+$/;

function historicalBindings(env: object) {
	return Object.entries(env).filter(
		(entry): entry is [string, object] =>
			historicalBinding.test(entry[0]) && typeof entry[1] === "object",
	);
}

/** Sealed directory rows and empty lookups this isolate holds, by historical binding name. */
export function listCachedSealedLogPartitions(env: object) {
	return historicalBindings(env).flatMap(([binding, d1]) => {
		const key = getD1BindingKey(d1);
		const cached = partitionCache.get(key);
		if (cached?.row?.state !== "sealed" || cached.expiresAt <= Date.now())
			return [];
		const misses = sealedMisses.get(key);
		return [
			{
				binding,
				row: cached.row,
				misses: misses?.partitionId === cached.row.id ? [...misses.keys] : [],
			},
		];
	});
}

/**
 * Adopt sealed rows an earlier isolate read from the same bindings until
 * `expiresAt`. Sealing fixes both bounds, so a new isolate need not wake an
 * idle partition to learn that a lookup cannot reach it.
 */
export function seedSealedLogPartitions(
	env: object,
	saved: readonly {
		binding: string;
		row: LogPartitionRow;
		misses?: readonly string[];
	}[],
	expiresAt: number,
) {
	const bindings = new Map(historicalBindings(env));
	for (const { binding, row, misses } of saved) {
		const d1 = bindings.get(binding);
		if (!d1 || row.state !== "sealed" || !isValidLogPartition(row)) continue;
		const key = getD1BindingKey(d1);
		const cached = partitionCache.get(key);
		if (!cached || cached.expiresAt <= Date.now())
			partitionCache.set(key, { expiresAt, row });
		if (misses?.length && !sealedMisses.has(key))
			sealedMisses.set(key, { partitionId: row.id, keys: new Set(misses) });
	}
}

/**
 * Run a point lookup on a logs partition. Sealing ends writes, so a sealed
 * partition that answered `key` with no row is not woken for it again. A
 * partition whose range is active or unknown is always read.
 */
export async function readLogPartitionUnlessMissed<T>(
	db: DbQueryClient,
	key: string,
	read: () => Promise<T | undefined>,
): Promise<T | undefined> {
	// Decide before reading: a range learned meanwhile may postdate the read.
	const partition = getCachedLogPartition(db);
	if (partition?.state !== "sealed") return read();
	const binding = getD1BindingKey(db.$client);
	let misses = sealedMisses.get(binding);
	if (misses?.partitionId === partition.id && misses.keys.has(key))
		return undefined;
	const row = await read();
	if (row !== undefined) return row;
	misses = sealedMisses.get(binding);
	if (misses?.partitionId !== partition.id) {
		misses = { partitionId: partition.id, keys: new Set() };
		sealedMisses.set(binding, misses);
	}
	misses.keys.add(key);
	if (misses.keys.size > SEALED_MISS_LIMIT)
		misses.keys.delete(misses.keys.values().next().value!);
	return undefined;
}

/** Undefined means no fresh directory read; null means the directory was empty. */
export function getCachedLogPartition(db: DbQueryClient) {
	const cached = partitionCache.get(getD1BindingKey(db.$client));
	return cached && cached.expiresAt > Date.now() ? cached.row : undefined;
}

/** Share validated data across requests, but keep pending D1 I/O invocation-local. */
export async function readLogPartition(db: DbQueryClient) {
	const row = getCachedLogPartition(db);
	if (row !== undefined) return row;
	const binding = getD1BindingKey(db.$client);
	const cached = partitionCache.get(binding);
	return memoizeD1InvocationRead(partitionReadKey, binding, async () => {
		try {
			const rows = await db
				.select()
				.from(logPartition)
				.where(isNotNull(logPartition.id))
				.orderBy(logPartition.id)
				.limit(2);
			if (rows.length > 1) throw new Error("Multiple log_partition rows");
			const partition = rows[0] ?? null;
			if (partition && !isValidLogPartition(partition))
				throw new Error("Invalid log_partition range or state");
			if (partitionCache.get(binding) === cached)
				partitionCache.set(binding, {
					// Sealing is final and fixes both bounds; an active row can still be sealed.
					expiresAt:
						partition?.state === "sealed" ? Infinity : Date.now() + 30_000,
					row: partition,
				});
			return partition;
		} catch (error) {
			invalidateD1InvocationRead(partitionReadKey, binding);
			throw error;
		}
	});
}
