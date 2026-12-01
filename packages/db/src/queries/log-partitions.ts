import type { DbClient } from "../client";
import { logPartition } from "../schema/logs-db";
import {
	LOGS_ORGANIZATION_TABLES,
	logDeletionFences,
	logDeletedSkillRuns,
} from "../schema/logs-db";
import { skillRunArtifacts } from "../schema/cognitive";
import { eq, getColumns, inArray, sql } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";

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
	for (const table of LOGS_ORGANIZATION_TABLES) {
		const column = getColumns(table).organizationId!;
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
	{ expiresAt: number; row: Promise<typeof logPartition.$inferSelect | null> }
>();

/** Coalesce concurrent reads across request clients, refreshing after 30 seconds. */
export function readLogPartition(db: DbClient) {
	const binding = db.$client;
	const cached = partitionCache.get(binding);
	if (cached && cached.expiresAt > Date.now()) return cached.row;
	const row = db
		.select()
		.from(logPartition)
		.limit(2)
		.then((rows) => {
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
			return partition;
		});
	const entry = { expiresAt: Date.now() + 30_000, row };
	partitionCache.set(binding, entry);
	void row.catch(() => {
		if (partitionCache.get(binding) === entry) partitionCache.delete(binding);
	});
	return row;
}
