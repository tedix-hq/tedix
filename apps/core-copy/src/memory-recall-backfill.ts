import type { PgQuery } from "../../../scripts/db/core-copy-types.ts";
import { RolloutError } from "../../../scripts/db/pg-migrations/errors.ts";
import { MEMORY_RECALL_VECTOR_MIGRATION } from "./schema-rollout.ts";

export async function backfillMemoryRecallVector(
	query: PgQuery,
	limit: number,
	after: string | null,
): Promise<{ updated: number; nextAfter: string | null }> {
	if (!Number.isInteger(limit) || limit < 1 || limit > 1_000)
		throw new RolloutError("limit must be an integer from 1 through 1000", 400);

	try {
		await query(
			"BEGIN; SET LOCAL lock_timeout = '2s'; SET LOCAL statement_timeout = '10s';",
			[],
		);
		const migration = await query(
			"SELECT name FROM core_copy_migrations WHERE name = $1",
			[MEMORY_RECALL_VECTOR_MIGRATION],
		);
		if (!migration.rows[0])
			throw new RolloutError(
				"Apply the reviewed recall vector migration before backfill",
				409,
			);

		// Use the primary key cursor to avoid rescanning the finished prefix.
		// The trigger computes the vector from the row locked by this statement.
		const { rows } = await query(
			`WITH batch AS (
				SELECT id FROM public.memory_facts
				WHERE recall_vector IS NULL ${after === null ? "" : "AND id > $2"}
				ORDER BY id
				LIMIT $1
				FOR UPDATE
			), filled AS (
				UPDATE public.memory_facts AS fact SET recall_vector = fact.recall_vector
				FROM batch WHERE fact.id = batch.id AND fact.recall_vector IS NULL
				RETURNING fact.id, fact.recall_vector IS NOT NULL AS populated
			)
			SELECT id, populated FROM filled ORDER BY id`,
			after === null ? [limit] : [limit, after],
		);
		const unpopulated = rows.find((row) => row.populated !== true);
		if (unpopulated)
			throw new RolloutError(
				`The recall vector trigger did not populate row ${unpopulated.id}`,
			);

		await query("COMMIT", []);
		const last = rows.at(-1);
		return { updated: rows.length, nextAfter: last ? String(last.id) : null };
	} catch (error) {
		await query("ROLLBACK", []).catch(() => undefined);
		throw error;
	}
}
