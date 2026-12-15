import { and, eq, lte, min, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import {
	graphProjectionConsumers as d1GraphProjectionConsumers,
	graphProjectionOutbox as d1GraphProjectionOutbox,
} from "../../schema/graph-projection";
import { coreStore } from "../../core-store/dialect";
import { getAffectedRows } from "../../utils/d1-result";

const GRAPH_PROJECTION_RETENTION_DAYS = 7;
/** Small delete batches keep each D1 write short; see the retention job. */
const GRAPH_PROJECTION_PRUNE_BATCH_SIZE = 250;

/**
 * SQLite-native UTC timestamp literal (`YYYY-MM-DD HH:MM:SS`).
 *
 * `graph_projection_outbox.created_at` has no TypeScript writer: every row is
 * stamped by a SQL trigger that leaves the column on its `CURRENT_TIMESTAMP`
 * default, so every stored value is space-separated (verified on production:
 * zero rows contain `T`). An ISO-8601 cutoff mis-sorts against those rows --
 * `'T'` (0x54) > `' '` (0x20), so a space-format row anywhere on the cutoff DAY
 * compares below an ISO cutoff and is pruned up to a day early. Same rule as
 * `deleteOldRowsBatched` in queries/catalog/maintenance.ts: the cutoff must
 * match the column's stored format.
 */
function sqliteUtcTimestamp(at: Date): string {
	return at.toISOString().slice(0, 19).replace("T", " ");
}

/**
 * Lowest sequence in the prunable set -- acknowledged and past retention -- or
 * null when nothing is prunable. Same join and predicate as the prune, so it is
 * exactly the keyset a working prune advances, which is what lets the prune
 * verify that its own reported deletions actually landed.
 */
async function prunableGraphProjectionHead(
	db: DbClient,
	cutoff: string,
): Promise<number | null> {
	const graphProjectionOutbox = coreTable(db, d1GraphProjectionOutbox);
	const graphProjectionConsumers = coreTable(db, d1GraphProjectionConsumers);
	const [row] = await db
		.select({ head: min(graphProjectionOutbox.sequence) })
		.from(graphProjectionOutbox)
		.innerJoin(
			graphProjectionConsumers,
			eq(
				graphProjectionConsumers.organizationId,
				graphProjectionOutbox.organizationId,
			),
		)
		.where(
			and(
				lte(
					graphProjectionOutbox.sequence,
					graphProjectionConsumers.lastProjectedSequence,
				),
				lte(graphProjectionOutbox.createdAt, cutoff),
			),
		);
	return row?.head ?? null;
}

/**
 * Delete only acknowledged events older than the diagnostic retention window,
 * in up to `maxBatches` keyset-bounded passes.
 *
 * Counts deletions from D1's `changes`, NOT from a `RETURNING` row count. The
 * distinction is load-bearing: the first wiring of this prune returned
 * `.returning().length`, which reports how many rows the statement MATCHED, so
 * five consecutive nightly runs reported 50,000 deletions (10 passes x the
 * 5,000 cap) against an outbox from which nothing had ever been deleted --
 * max(sequence) - min(sequence) + 1 still equalled the row count. `changes` is
 * the only count that distinguishes "deleted" from "matched", and the loop's
 * short-batch exit needs that same distinction to terminate at all.
 *
 * A prune that reports deletions must move the prunable head. When it does not,
 * throw rather than return a number nobody can trust: an ineffective prune is a
 * defect, and the alternative is another five nights of false success.
 */
export async function pruneAcknowledgedGraphProjectionEvents(
	db: DbClient,
	options?: {
		now?: Date;
		retentionDays?: number;
		limit?: number;
		maxBatches?: number;
	},
): Promise<number> {
	const graphProjectionOutbox = coreTable(db, d1GraphProjectionOutbox);
	const graphProjectionConsumers = coreTable(db, d1GraphProjectionConsumers);
	const now = options?.now ?? new Date();
	const retentionDays = Math.max(
		1,
		Math.min(
			90,
			Math.trunc(options?.retentionDays ?? GRAPH_PROJECTION_RETENTION_DAYS),
		),
	);
	const limit = Math.max(
		1,
		Math.min(
			5_000,
			Math.trunc(options?.limit ?? GRAPH_PROJECTION_PRUNE_BATCH_SIZE),
		),
	);
	const maxBatches = Math.max(
		1,
		Math.min(50, Math.trunc(options?.maxBatches ?? 1)),
	);
	const cutoff = sqliteUtcTimestamp(
		new Date(now.getTime() - retentionDays * 24 * 60 * 60 * 1000),
	);
	const headBefore = await prunableGraphProjectionHead(db, cutoff);
	if (headBefore === null) return 0;

	let removed = 0;
	for (let batch = 0; batch < maxBatches; batch += 1) {
		// `DELETE ... WHERE sequence IN (SELECT ... LIMIT n)` is the portable
		// bounded-delete idiom the other retention prunes use (D1 has no
		// `DELETE ... LIMIT`), and it binds two params regardless of batch size,
		// so it is immune to D1's 100-bound-param ceiling.
		const statement = db.delete(graphProjectionOutbox).where(
			sql`${graphProjectionOutbox.sequence} in (
				select ${graphProjectionOutbox.sequence}
				  from ${graphProjectionOutbox}
				  join ${graphProjectionConsumers}
				    on ${graphProjectionConsumers.organizationId} = ${graphProjectionOutbox.organizationId}
				 where ${graphProjectionOutbox.sequence} <= ${graphProjectionConsumers.lastProjectedSequence}
				   and ${graphProjectionOutbox.createdAt} <= ${cutoff}
				 order by ${graphProjectionOutbox.sequence}
				 limit ${limit}
			)`,
		);
		const batchRemoved =
			coreStore(db) === "postgres"
				? (
						await statement.returning({
							sequence: graphProjectionOutbox.sequence,
						})
					).length
				: getAffectedRows(await statement);
		removed += batchRemoved;
		if (batchRemoved < limit) break;
		if (batch + 1 < maxBatches)
			await new Promise((resolve) => setTimeout(resolve, 1_000));
	}

	if (removed > 0) {
		const headAfter = await prunableGraphProjectionHead(db, cutoff);
		if (headAfter !== null && headAfter <= headBefore) {
			throw new Error(
				`graph-projection outbox prune reported ${removed} deleted row(s) but the prunable head did not advance past ${headBefore}`,
			);
		}
	}
	return removed;
}
