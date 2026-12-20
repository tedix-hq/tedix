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

const partitionCache = new WeakMap<
	object,
	{ expiresAt: number; row: typeof logPartition.$inferSelect | null }
>();
const partitionReadKey = "log_partition";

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
			if (
				partition &&
				(!["active", "sealed"].includes(partition.state) ||
					!Number.isFinite(Date.parse(partition.fromTs)) ||
					(partition.state === "active"
						? partition.toTs !== null
						: partition.toTs === null ||
							!Number.isFinite(Date.parse(partition.toTs)) ||
							Date.parse(partition.toTs) < Date.parse(partition.fromTs)))
			)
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
