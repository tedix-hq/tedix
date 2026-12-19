import type { DbQueryClient } from "../../query-client";
import { batchNonEmpty, chunkForBoundParams } from "../../utils/batch";
import { buildPlatformCronCheckpointStatement } from "./checkpoints";
import { buildPlatformCronExecutionFinishStatement } from "./executions";
import { type CronWrites, cronWrites } from "./write-context";

/** Scope collection to one invocation, including its awaited background paths. */
export async function withPlatformCronWriteBatch<T>(
	db: DbQueryClient,
	run: () => Promise<T>,
	flush: (write: () => Promise<void>) => Promise<void>,
): Promise<T> {
	const writes: CronWrites = { receipts: [], checkpoints: [] };
	return cronWrites.run(writes, async () => {
		let failed = false;
		try {
			return await run();
		} catch (error) {
			failed = true;
			throw error;
		} finally {
			try {
				await flush(() => writePlatformCronBatch(db, writes));
			} catch (error) {
				// The caller logs flush errors; preserve the original dispatch failure.
				if (!failed) throw error;
			}
		}
	});
}

async function writePlatformCronBatch(
	db: DbQueryClient,
	writes: CronWrites,
): Promise<void> {
	const receipts = chunkForBoundParams(writes.receipts, 50).map((rows) =>
		buildPlatformCronExecutionFinishStatement(db, rows),
	);
	const checkpoints = chunkForBoundParams(writes.checkpoints, 50).map((rows) =>
		buildPlatformCronCheckpointStatement(db, rows),
	);
	const statements = [...receipts, ...checkpoints];
	if (statements.length) await db.batch(batchNonEmpty(statements));
}
