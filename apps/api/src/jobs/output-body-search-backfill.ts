import { coreQueryDb } from "@tedix/db/core-store/scope";
import {
	getPlatformCronCheckpoint,
	putPlatformCronCheckpoint,
} from "@tedix/db/queries/platform-cron-executions/checkpoints";
import {
	indexCurrentOutputBody,
	listUnindexedOutputBodies,
} from "@tedix/db/queries/workspace-feed/output-body-search";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import { readOutputRevisionStorage } from "../services/os-output-revision-body-store";
import { outputBodySearchText } from "../services/os-output-search-text";

const CHECKPOINT = "output-body-search-backfill";

/** Catch up existing files and retry saves whose projection was still pending. */
export async function backfillOutputBodySearch(env: CloudflareEnv) {
	const db = coreQueryDb(env);
	const after = Number(await getPlatformCronCheckpoint(db, CHECKPOINT));
	const rows = await listUnindexedOutputBodies(db, after, 24);
	let indexed = 0;
	for (const row of rows) {
		try {
			const stored = await readOutputRevisionStorage(
				{ ...row, content: "" },
				env.R2_BUCKET,
			);
			// A wrapped upload keeps its existing excerpt search and has no
			// Doc or Slides passage to open.
			const text = outputBodySearchText(JSON.parse(stored.content)) ?? "";
			await indexCurrentOutputBody(db, row, text);
			indexed++;
		} catch (error) {
			console.warn("output_body_search_backfill_pending", {
				outputId: row.outputId,
				exception: safeExceptionTopology(error),
			});
		}
	}
	// Cycle back so a missing object can't hold up others, and rows committed
	// behind the cursor (including via restored projections) are retried.
	const through = rows.at(-1)?.sequence ?? 0;
	if (through !== after)
		await putPlatformCronCheckpoint(db, CHECKPOINT, String(through));
	return { scanned: rows.length, indexed };
}
