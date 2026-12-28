import { eq, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import type { DbClient } from "../../client";
import { platformCronCheckpoints as checkpoints } from "../../schema-pg/tables/platform";
import { binary } from "./commitment-changes";

export type CommitmentWakeCursor = NonNullable<
	typeof checkpoints.$inferSelect.cursor
>;

/** A stored page cursor that is absent or strictly before the next one. */
export function commitmentWakeCursorBefore(
	column: SQLWrapper,
	cursor: CommitmentWakeCursor,
): SQL {
	const field = (name: "changedAt" | "key" | "tediId") =>
		binary(sql`${column}->>${sql.raw(`'${name}'`)}`);
	return sql`(${column} IS NULL OR (${field("changedAt")}, ${field("key")}, ${field("tediId")}) < (${cursor.changedAt}, ${cursor.key}, ${cursor.tediId}))`;
}

export async function getCommitmentWakeCursor(
	db: DbClient,
	after: string,
): Promise<CommitmentWakeCursor | null> {
	const [row] = await db
		.select({ cursor: checkpoints.cursor })
		.from(checkpoints)
		.where(
			sql`${checkpoints.scheduleId} = 'commitment-wakes' AND ${checkpoints.through} = ${after}`,
		)
		.limit(1);
	return row?.cursor ?? null;
}

export async function advanceCommitmentWakeCursor(
	db: DbClient,
	after: string,
	cursor: CommitmentWakeCursor,
): Promise<void> {
	await db.update(checkpoints).set({ cursor }).where(sql`
		${checkpoints.scheduleId} = 'commitment-wakes' AND ${checkpoints.through} = ${after}
		AND ${commitmentWakeCursorBefore(checkpoints.cursor, cursor)}`);
}

export async function lastCommitmentWakeCheckpoint(
	db: DbClient,
): Promise<string | null> {
	const [cursor] = await db
		.select()
		.from(checkpoints)
		.where(eq(checkpoints.scheduleId, "commitment-wakes"))
		.limit(1);
	return cursor?.through ?? null;
}

export async function advanceCommitmentWakeCheckpoint(
	db: DbClient,
	through: string,
): Promise<void> {
	await db
		.insert(checkpoints)
		.values({ scheduleId: "commitment-wakes", through })
		.onConflictDoUpdate({
			target: checkpoints.scheduleId,
			set: { through, cursor: null },
			setWhere: sql`${checkpoints.through} < ${through}`,
		});
}
