import { sql } from "drizzle-orm";
import { notWaitingRule } from "../memory-graph/recall-query";
import type { PreflightCheck } from "./types";

const ORCHARD_PROOF_KEY = "fictional:orchard-memory-proof-20261018";

/**
 * Work a91e43ad: how many names lose facts in use because mentions of facts
 * no longer in use fill the 64 (word search) or 128 (graph) mentions a memory
 * search reads per name, in mention order. A hidden fact is one that would be
 * read if only mentions of facts in use counted towards that limit.
 */
function mentionLimitCheck(): PreflightCheck {
	return {
		check: "names whose mentions of retired facts fill the search limits",
		statement: sql`SELECT count(*)::int AS names,
			coalesce(sum(n.mentions), 0)::int AS "activeMentions",
			coalesce(sum(n.archived), 0)::int AS "archivedMentions",
			coalesce(max(n.mentions), 0)::int AS "mostMentions",
			coalesce(max(n.archived), 0)::int AS "mostArchivedMentions",
			count(*) FILTER (WHERE n.archived > 40)::int AS "over40Archived",
			count(*) FILTER (WHERE n.archived > 40 AND n.used > 0)::int AS "over40ArchivedWithFactInUse",
			count(*) FILTER (WHERE n.mentions - n.used > 40)::int AS "over40NotInUse",
			count(*) FILTER (WHERE n.mentions > 64)::int AS "over64Mentions",
			count(*) FILTER (WHERE n.mentions > 512)::int AS "over512Mentions",
			count(*) FILTER (WHERE n.hidden64 > 0)::int AS "namesHidingAt64",
			count(*) FILTER (WHERE n.hidden128 > 0)::int AS "namesHidingAt128",
			count(*) FILTER (WHERE n.hidden512 > 0)::int AS "namesHidingAt512",
			coalesce(sum(n.hidden64), 0)::int AS "mentionsHiddenAt64",
			coalesce(sum(n.hidden128), 0)::int AS "mentionsHiddenAt128",
			coalesce(max(n."firstUsed"), 0)::int AS "latestFirstPlaceInUse"
			FROM (SELECT count(*) AS mentions,
					count(*) FILTER (WHERE m.archived) AS archived,
					count(*) FILTER (WHERE m.used) AS used,
					count(*) FILTER (WHERE m.used AND m.place > 64 AND m."usedPlace" <= 64) AS hidden64,
					count(*) FILTER (WHERE m.used AND m.place > 128 AND m."usedPlace" <= 128) AS hidden128,
					count(*) FILTER (WHERE m.used AND m.place > 512 AND m."usedPlace" <= 64) AS hidden512,
					min(m.place) FILTER (WHERE m.used) AS "firstUsed"
				FROM (SELECT p.*,
						row_number() OVER w AS place,
						count(*) FILTER (WHERE p.used) OVER w AS "usedPlace"
					FROM (SELECT r.organization_id, r.entity_id, r.mention_id,
							coalesce(f.archived_at IS NOT NULL, false) AS archived,
							coalesce(f.id IS NOT NULL AND f.archived_at IS NULL
								AND coalesce(f.review_status, '') NOT IN ('restricted','rejected','superseded','stale','disputed')
								AND ${notWaitingRule(sql`f.review_status`, sql`f.topic_key`)}, false) AS used
						FROM memory_entity_resolutions AS r
						JOIN memory_entities AS e ON e.id = r.entity_id AND e.organization_id = r.organization_id AND e.status = 'active'
						LEFT JOIN memory_entity_mentions AS mention ON mention.id = r.mention_id AND mention.organization_id = r.organization_id
						LEFT JOIN memory_facts AS f ON f.id = mention.source_fact_id AND f.organization_id = r.organization_id
						WHERE r.status = 'active' AND r.valid_to IS NULL) AS p
					WINDOW w AS (PARTITION BY p.organization_id, p.entity_id ORDER BY p.mention_id ROWS UNBOUNDED PRECEDING)) AS m
				GROUP BY m.organization_id, m.entity_id) AS n`,
	};
}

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
		mentionLimitCheck(),
	];
}
