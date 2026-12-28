import { eq, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { platformCronCheckpoints as checkpoints } from "../../schema-pg/tables/platform";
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
		.insert(checkpoints)
		.values({
			scheduleId: `${RETRY_PREFIX}${through}:${JSON.stringify(cursor)}`,
			through,
			cursor,
		})
		.onConflictDoNothing();
}

export async function listCommitmentWakeRetryPages(db: DbClient) {
	return db
		.select()
		.from(checkpoints)
		.where(
			sql`${binary(checkpoints.scheduleId)} >= ${RETRY_PREFIX} AND ${binary(checkpoints.scheduleId)} < ${RETRY_PREFIX + "~"}`,
		)
		.orderBy(binary(checkpoints.scheduleId))
		.limit(10);
}

export async function removeCommitmentWakeRetryPage(
	db: DbClient,
	scheduleId: string,
) {
	await db.delete(checkpoints).where(eq(checkpoints.scheduleId, scheduleId));
}
