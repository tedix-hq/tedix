import { eq, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { jsonRows, rowField } from "./json-rows";
import { type CheckpointAdvance, cronWrites } from "./write-context";
import { booleanValue } from "../../core-store/pg-sql";
import { platformCronCheckpoints } from "../../schema-pg/tables/platform";

export function buildPlatformCronCheckpointStatement(
	db: DbQueryClient,
	advances: CheckpointAdvance[],
) {
	// JSON rows keep the parameter count independent of chunk length.

	const incoming = (field: string) =>
		sql`(SELECT ${rowField(field)} FROM ${jsonRows(advances)} WHERE ${rowField("scheduleId")} = excluded.schedule_id LIMIT 1)`;
	return db
		.insert(platformCronCheckpoints)
		.select(
			db
				.select({
					scheduleId: sql<string>`${rowField("scheduleId")}`.as("schedule_id"),
					through: sql<string>`${rowField("through")}`.as("through"),
					cursor: sql<
						typeof platformCronCheckpoints.$inferSelect.cursor
					>`${rowField("cursor", "json")}`.as("cursor"),
				})
				.from(jsonRows(advances))
				.where(booleanValue(true)),
		)
		.onConflictDoUpdate({
			target: platformCronCheckpoints.scheduleId,
			set: {
				through: sql`excluded.through`,
				cursor: sql`CASE WHEN ${incoming("cursor")} IS NOT NULL THEN excluded.cursor ELSE ${platformCronCheckpoints.cursor} END`,
			},
			setWhere: sql`CASE ${incoming("mode")}
			WHEN 'newer' THEN ${platformCronCheckpoints.through} < excluded.through
			WHEN 'numeric' THEN CAST(${platformCronCheckpoints.through} AS BIGINT) < CAST(excluded.through AS BIGINT)
			WHEN 'cas' THEN ${platformCronCheckpoints.through} = ${incoming("previous")}
			ELSE ${booleanValue(false)} END`,
		});
}

export async function advancePlatformCronCheckpoint(
	db: DbQueryClient,
	advance: CheckpointAdvance,
): Promise<void> {
	const writes = cronWrites.getStore();
	if (writes) {
		const previous = writes.checkpoints.find(
			(row) => row.scheduleId === advance.scheduleId,
		);
		if (previous) {
			// Repeated monotonic advances collapse to the furthest boundary. CAS
			// advances retain the original fence while moving the target forward.
			if (
				advance.mode === "cas"
					? advance.previous === previous.through
					: advance.mode === "numeric"
						? Number(advance.through) > Number(previous.through)
						: advance.through > previous.through
			) {
				Object.assign(
					previous,
					advance,
					advance.mode === "cas" ? { previous: previous.previous } : {},
				);
			}
		} else writes.checkpoints.push(advance);
		return;
	}
	await buildPlatformCronCheckpointStatement(db, [advance]);
}

/** Read a named progress marker kept apart from the receipts and their retention. */
export async function getPlatformCronCheckpoint(
	db: DbQueryClient,
	scheduleId: string,
): Promise<string | null> {
	const [row] = await db
		.select({ through: platformCronCheckpoints.through })
		.from(platformCronCheckpoints)
		.where(eq(platformCronCheckpoints.scheduleId, scheduleId))
		.limit(1);
	return row?.through ?? null;
}

export async function putPlatformCronCheckpoint(
	db: DbQueryClient,
	scheduleId: string,
	through: string,
): Promise<void> {
	await db
		.insert(platformCronCheckpoints)
		.values({ scheduleId, through })
		.onConflictDoUpdate({
			target: platformCronCheckpoints.scheduleId,
			set: { through },
		});
}
