import { eq, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { booleanValue } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { platformCronCheckpoints as d1Checkpoints } from "../../schema/platform-cron-executions";
import { jsonRows, rowField } from "./json-rows";
import { type CheckpointAdvance, cronWrites } from "./write-context";

export function buildPlatformCronCheckpointStatement(
	db: DbQueryClient,
	advances: CheckpointAdvance[],
) {
	// JSON rows keep the parameter count independent of chunk length.
	const platformCronCheckpoints = coreTable(db, d1Checkpoints);
	const incoming = (field: string) =>
		sql`(SELECT ${rowField(db, field)} FROM ${jsonRows(db, advances)} WHERE ${rowField(db, "scheduleId")} = excluded.schedule_id LIMIT 1)`;
	return db
		.insert(platformCronCheckpoints)
		.select(
			db
				.select({
					scheduleId: sql<string>`${rowField(db, "scheduleId")}`.as(
						"schedule_id",
					),
					through: sql<string>`${rowField(db, "through")}`.as("through"),
					cursor: sql<
						typeof d1Checkpoints.$inferSelect.cursor
					>`${rowField(db, "cursor", "json")}`.as("cursor"),
				})
				.from(jsonRows(db, advances))
				.where(booleanValue(db, true)),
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
			ELSE ${booleanValue(db, false)} END`,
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
	const platformCronCheckpoints = coreTable(db, d1Checkpoints);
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
	const platformCronCheckpoints = coreTable(db, d1Checkpoints);
	await db
		.insert(platformCronCheckpoints)
		.values({ scheduleId, through })
		.onConflictDoUpdate({
			target: platformCronCheckpoints.scheduleId,
			set: { through },
		});
}
