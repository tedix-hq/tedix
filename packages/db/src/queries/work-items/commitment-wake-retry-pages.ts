import { eq, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { platformCronCheckpoints } from "../../schema/platform-cron-executions";
import { binary } from "./commitment-changes";
import type { CommitmentWakeCursor } from "./commitment-wake-cursor";

const RETRY_PREFIX = "commitment-wakes:retry:";

/** Retry pointers reuse the scan checkpoint store; the events remain canonical. */
export async function retainCommitmentWakePage(
	db: DbClient,
	through: string,
	cursor: CommitmentWakeCursor | null,
): Promise<void> {
	await db
		.insert(coreTable(db, platformCronCheckpoints))
		.values({
			scheduleId: `${RETRY_PREFIX}${through}:${JSON.stringify(cursor)}`,
			through,
			cursor,
		})
		.onConflictDoNothing();
}

export async function listCommitmentWakeRetryPages(db: DbClient) {
	const checkpoints = coreTable(db, platformCronCheckpoints);
	return db
		.select()
		.from(checkpoints)
		.where(
			sql`${binary(db, checkpoints.scheduleId)} >= ${RETRY_PREFIX} AND ${binary(db, checkpoints.scheduleId)} < ${RETRY_PREFIX + "~"}`,
		)
		.orderBy(binary(db, checkpoints.scheduleId))
		.limit(10);
}

export async function removeCommitmentWakeRetryPage(
	db: DbClient,
	scheduleId: string,
) {
	const checkpoints = coreTable(db, platformCronCheckpoints);
	await db.delete(checkpoints).where(eq(checkpoints.scheduleId, scheduleId));
}
