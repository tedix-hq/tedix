import { sql } from "drizzle-orm";
import type { PreflightCheck } from "./types";

const ORCHARD_PROOF_KEY = "fictional:orchard-memory-proof-20261018";

/** Report 4 (Work 964409bb): the orchard proof facts the browse filter hides, and duplicate muscle memory. */
export function memoryPreflightChecks(): PreflightCheck[] {
	const prefix = `${ORCHARD_PROOF_KEY}:`;
	const topic = sql`strpos(coalesce(f.topic_key, '') || ':', ${prefix}) = 1`;
	const entity = sql`strpos(coalesce(f.metadata #>> '{consolidation,entityKey}', '') || ':', ${prefix}) = 1`;
	const unsuffixed = sql`(coalesce(f.topic_key, '') = ${ORCHARD_PROOF_KEY} OR coalesce(f.metadata #>> '{consolidation,entityKey}', '') = ${ORCHARD_PROOF_KEY})`;
	return [
		{
			check: "memory_facts matching the orchard proof browse filter",
			staleFigure: 35,
			statement: sql`SELECT count(*)::int AS facts,
				count(*) FILTER (WHERE f.archived_at IS NULL)::int AS unarchived,
				count(*) FILTER (WHERE ${unsuffixed})::int AS unsuffixed,
				count(*) FILTER (WHERE ${unsuffixed} AND f.archived_at IS NULL)::int AS "unsuffixedUnarchived",
				count(*) FILTER (WHERE NOT ${unsuffixed})::int AS suffixed,
				count(*) FILTER (WHERE NOT ${unsuffixed} AND f.archived_at IS NULL)::int AS "suffixedUnarchived",
				count(*) FILTER (WHERE ${topic})::int AS "byTopicKey",
				count(*) FILTER (WHERE ${entity})::int AS "byEntityKey",
				count(*) FILTER (WHERE left(f.created_at, 10) >= '2026-12-15')::int AS "createdSince15Dec",
				count(DISTINCT f.organization_id)::int AS organizations,
				(SELECT count(*)::int FROM memory_entity_mentions AS mention
					WHERE mention.source_fact_id IN (SELECT f2.id FROM memory_facts AS f2
						WHERE strpos(coalesce(f2.topic_key, '') || ':', ${prefix}) = 1
							OR strpos(coalesce(f2.metadata #>> '{consolidation,entityKey}', '') || ':', ${prefix}) = 1)) AS "linkedEntityMentions"
				FROM memory_facts AS f
				WHERE ${topic} OR ${entity}`,
		},
		{
			check: "tedi_muscle_memory duplicate (tedi_id, name) groups",
			staleFigure: 1,
			statement: sql`SELECT count(*)::int AS groups, coalesce(sum(d.rows), 0)::int AS rows
				FROM (SELECT count(*) AS rows FROM tedi_muscle_memory
					GROUP BY tedi_id, name HAVING count(*) > 1) AS d`,
		},
	];
}
