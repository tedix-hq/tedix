import { eq, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { jsonRead } from "../../core-store/dialect";
import {
	platformCronCheckpoints,
	platformCronExecutions,
} from "../../schema/platform-cron-executions";
import { binary } from "./commitment-changes";

export type CommitmentWakeCursor = NonNullable<
	typeof platformCronCheckpoints.$inferSelect.cursor
>;

/** A stored page cursor that is absent or strictly before the next one. */
export function commitmentWakeCursorBefore(
	db: object,
	column: SQLWrapper,
	cursor: CommitmentWakeCursor,
): SQL {
	const field = (name: string) => binary(db, jsonRead(db, column, [name]));
	return sql`(${column} IS NULL OR (${field("changedAt")}, ${field("key")}, ${field("tediId")}) < (${cursor.changedAt}, ${cursor.key}, ${cursor.tediId}))`;
}

export async function getCommitmentWakeCursor(
	db: DbClient,
	after: string,
): Promise<CommitmentWakeCursor | null> {
	const checkpoints = coreTable(db, platformCronCheckpoints);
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
	const checkpoints = coreTable(db, platformCronCheckpoints);
	await db.update(checkpoints).set({ cursor }).where(sql`
		${checkpoints.scheduleId} = 'commitment-wakes' AND ${checkpoints.through} = ${after}
		AND ${commitmentWakeCursorBefore(db, checkpoints.cursor, cursor)}`);
}

export async function lastCommitmentWakeCheckpoint(
	db: DbClient,
): Promise<string | null> {
	const checkpoints = coreTable(db, platformCronCheckpoints);
	const executions = coreTable(db, platformCronExecutions);
	const [cursor] = await db
		.select()
		.from(checkpoints)
		.where(eq(checkpoints.scheduleId, "commitment-wakes"))
		.limit(1);
	if (cursor) return cursor.through;
	const [row] = await db
		.select({
			successful: sql<
				string | null
			>`max(CASE WHEN ${executions.status} = 'success' THEN ${executions.scheduledAt} END)`.as(
				"successful",
			),
			firstFire: sql<string | null>`min(${executions.scheduledAt})`.as(
				"firstFire",
			),
		})
		.from(executions)
		.where(eq(executions.scheduleId, "commitment-wakes"));
	const legacy = row?.successful ?? row?.firstFire;
	if (!legacy) return null;
	// Success covered the eligible boundary; a first failed fire also owes its initial window.
	const eligible =
		Math.floor((Date.parse(legacy) - 30_000) / 120_000) * 120_000;
	return new Date(eligible - (row?.successful ? 0 : 120_000)).toISOString();
}

export async function advanceCommitmentWakeCheckpoint(
	db: DbClient,
	through: string,
): Promise<void> {
	const checkpoints = coreTable(db, platformCronCheckpoints);
	await db
		.insert(checkpoints)
		.values({ scheduleId: "commitment-wakes", through })
		.onConflictDoUpdate({
			target: checkpoints.scheduleId,
			set: { through, cursor: null },
			setWhere: sql`${checkpoints.through} < ${through}`,
		});
}
