import { count, gt, isNull, sql } from "drizzle-orm";
import { withinStatementBudget } from "../core-store/statement-budget";
import type { DbQueryClient } from "../query-client";
import { tediRuntimeEvents, tedis } from "../schema-pg/core";

const LEDGER_PAGE_SIZE = 8_192;

export async function readLedgerTimestampCensusPage(
	db: DbQueryClient,
	afterId: string | undefined,
	budgetMs: number,
) {
	const { id, kind, conversationId, runId, createdAt } = tediRuntimeEvents;
	// Bound the number of ledger rows examined even when message sources are
	// sparse. Order by the primary key: the timestamp itself can be malformed.
	const source = sql<"message" | "delta" | null>`CASE
		WHEN ${conversationId} IS NULL THEN NULL
		WHEN ${kind} IN ('message.received', 'message.completed') THEN 'message'
		WHEN ${kind} = 'message.delta' AND ${runId} IS NOT NULL THEN 'delta'
		ELSE NULL END`;
	const rows = await withinStatementBudget(
		db,
		db
			.select({
				id,
				source,
				createdAt: sql<
					string | null
				>`CASE WHEN (${source}) IS NOT NULL THEN ${createdAt} END`,
			})
			.from(tediRuntimeEvents)
			.where(afterId === undefined ? undefined : gt(id, afterId))
			.orderBy(id)
			.limit(LEDGER_PAGE_SIZE + 1),
		budgetMs,
	);
	const page = rows.slice(0, LEDGER_PAGE_SIZE);
	const counts = {
		ledgerRowsScanned: page.length,
		messageRows: 0,
		unparseableMessageTimestamps: 0,
		deltaSourceCandidates: 0,
		unparseableDeltaCandidateTimestamps: 0,
	};
	for (const row of page) {
		if (row.source === null) continue;
		// Match the compaction reader's JavaScript parser rather than casting
		// to Postgres timestamptz, which accepts different strings.
		const invalid =
			row.createdAt === null || Number.isNaN(Date.parse(row.createdAt));
		if (row.source === "message") {
			counts.messageRows++;
			if (invalid) counts.unparseableMessageTimestamps++;
		} else {
			counts.deltaSourceCandidates++;
			if (invalid) counts.unparseableDeltaCandidateTimestamps++;
		}
	}
	return {
		counts,
		afterId: rows.length > LEDGER_PAGE_SIZE ? page.at(-1)!.id : null,
	};
}

export async function countTedisWithoutRuntimeProfile(
	db: DbQueryClient,
	budgetMs: number,
): Promise<number> {
	const [row] = await withinStatementBudget(
		db,
		db
			.select({ total: count() })
			.from(tedis)
			.where(isNull(tedis.runtimeProfileId)),
		budgetMs,
	);
	if (!row) throw new Error("Runtime profile count missing");
	return row.total;
}
