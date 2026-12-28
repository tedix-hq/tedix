import {
	graphProjectionConsumers,
	graphProjectionOutbox,
} from "../../schema-pg/tables/memory";
import { and, eq, lte, min, sql } from "drizzle-orm";
import type { DbClient } from "../../client";

const GRAPH_PROJECTION_RETENTION_DAYS = 7;
/** Small delete batches keep each write short; see the retention job. */
const GRAPH_PROJECTION_PRUNE_BATCH_SIZE = 250;

/** Preserve the space-separated UTC format used by the outbox trigger. */
function outboxTimestamp(at: Date): string {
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
	const cutoff = outboxTimestamp(
		new Date(now.getTime() - retentionDays * 24 * 60 * 60 * 1000),
	);
	const headBefore = await prunableGraphProjectionHead(db, cutoff);
	if (headBefore === null) return 0;

	let removed = 0;
	for (let batch = 0; batch < maxBatches; batch += 1) {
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
		const batchRemoved = (
			await statement.returning({
				sequence: graphProjectionOutbox.sequence,
			})
		).length;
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
