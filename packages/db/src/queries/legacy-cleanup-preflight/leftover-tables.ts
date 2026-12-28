import { sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { readLogPartition } from "../log-partitions";
import type { LegacyCleanupPreflightRow } from "../production-reports";
import type { PreflightCheck } from "./types";

const CONSOLIDATED = sql`('consolidation://observation', 'consolidation://standing_summary')`;
/** Organizations one check lists; its summary check names how many there are. */
const ORGANIZATION_ROWS = 80;

/**
 * Work 6f22e035: what the deferred migration
 * 20261209140358_drop-wave-1c-leftover-tables would drop or touch. A table
 * it already dropped is reported as absent.
 */
export function leftoverTableChecks(): PreflightCheck[] {
	const marker = sql`CASE WHEN b.organization_id IS NULL THEN 'missing' WHEN b.done THEN 'true' ELSE 'false' END`;
	// The same link rule as the memory_facts triggers.
	const evidence = sql`SELECT DISTINCT f.organization_id, f.id AS consolidated_id, f.source, citation.value ->> 'id' AS cited_id
		FROM memory_facts AS f
		CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(f.metadata #> '{consolidation,evidence,sources}') = 'array'
			THEN f.metadata #> '{consolidation,evidence,sources}' ELSE '[]'::jsonb END) AS citation(value)
		WHERE f.source IN ${CONSOLIDATED}
			AND jsonb_typeof(citation.value) = 'object' AND jsonb_typeof(citation.value -> 'id') = 'string'`;
	return [
		{
			check: "organizations",
			statement: sql`SELECT count(*)::int AS organizations,
				count(f.organization_id)::int AS "withConsolidatedFacts",
				coalesce(sum(f.observations), 0)::int AS observations,
				coalesce(sum(f.summaries), 0)::int AS "standingSummaries"
				FROM organizations AS o
				LEFT JOIN (SELECT organization_id,
						count(*) FILTER (WHERE source = 'consolidation://observation') AS observations,
						count(*) FILTER (WHERE source = 'consolidation://standing_summary') AS summaries
					FROM memory_facts WHERE source IN ${CONSOLIDATED} GROUP BY organization_id) AS f
					ON f.organization_id = o.id`,
		},
		{
			check: "citation markers by state",
			table: "memory_fact_citation_backfills",
			statement: sql`SELECT ${marker} AS marker, count(*)::int AS organizations,
				count(f.organization_id)::int AS "withConsolidatedFacts"
				FROM organizations AS o
				LEFT JOIN memory_fact_citation_backfills AS b ON b.organization_id = o.id
				LEFT JOIN (SELECT DISTINCT organization_id FROM memory_facts WHERE source IN ${CONSOLIDATED}) AS f
					ON f.organization_id = o.id
				GROUP BY 1 ORDER BY 1`,
		},
		{
			check: "citation marker by organization",
			table: "memory_fact_citation_backfills",
			maxRows: ORGANIZATION_ROWS,
			statement: sql`SELECT o.id AS "organizationId", ${marker} AS marker,
				f.organization_id IS NOT NULL AS "hasConsolidatedFacts"
				FROM organizations AS o
				LEFT JOIN memory_fact_citation_backfills AS b ON b.organization_id = o.id
				LEFT JOIN (SELECT DISTINCT organization_id FROM memory_facts WHERE source IN ${CONSOLIDATED}) AS f
					ON f.organization_id = o.id
				WHERE b.organization_id IS NOT NULL OR f.organization_id IS NOT NULL
				ORDER BY o.id`,
		},
		{
			check: "citation links by organization",
			maxRows: ORGANIZATION_ROWS,
			statement: sql`SELECT e.organization_id AS "organizationId",
				count(*) FILTER (WHERE e.source = 'consolidation://observation')::int AS "observationLinks",
				count(*) FILTER (WHERE e.source = 'consolidation://standing_summary')::int AS "summaryLinks",
				count(*) FILTER (WHERE c.consolidated_fact_id IS NULL)::int AS missing
				FROM (${evidence}) AS e
				LEFT JOIN memory_fact_citations AS c ON c.organization_id = e.organization_id
					AND c.consolidated_fact_id = e.consolidated_id AND c.cited_fact_id = e.cited_id
				GROUP BY e.organization_id ORDER BY 4 DESC, 1`,
		},
		{
			// Tells "no consolidated facts" from a source name this report misses.
			// Counting every fact timed out on the primary (57014), so this reads
			// only the index range of names starting with "consolidation" and takes
			// the table size from the planner's estimate.
			check: "memory facts, any source",
			statement: sql`SELECT count(*)::int AS "consolidationSource",
				count(*) FILTER (WHERE source NOT IN ${CONSOLIDATED})::int AS "otherConsolidationSource",
				(SELECT greatest(reltuples, 0)::bigint FROM pg_class
					WHERE oid = to_regclass('memory_facts')) AS "estimatedFacts"
				FROM memory_facts
				WHERE source >= 'consolidation' AND source < 'consolidatioo'
					AND source LIKE 'consolidation%'`,
		},
		{
			// The triggers link the evidence of a fact with any source.
			check: "stored citations",
			statement: sql`SELECT count(*)::int AS rows FROM memory_fact_citations`,
		},
		{
			check: "index on (organization_id, cited_fact_id)",
			statement: sql`SELECT i.indexrelid IS NOT NULL AS exists, i.indisvalid AS valid, i.indisready AS ready,
				i.indislive AS live, pg_get_indexdef(i.indexrelid) AS definition, s.idx_scan::int AS scans
				FROM (SELECT to_regclass('idx_memory_fact_citations_org_cited') AS id) AS n
				LEFT JOIN pg_index AS i ON i.indexrelid = n.id
				LEFT JOIN pg_stat_user_indexes AS s ON s.indexrelid = n.id`,
		},
		{
			check: "jobs",
			table: "jobs",
			statement: sql`SELECT count(*)::int AS rows,
				count(*) FILTER (WHERE status = 'pending')::int AS pending,
				count(*) FILTER (WHERE status = 'running')::int AS running FROM jobs`,
		},
		{
			check: "jobs by type and status",
			table: "jobs",
			statement: sql`SELECT type, status, count(*)::int AS rows FROM jobs GROUP BY 1, 2 ORDER BY 1, 2`,
		},
		{
			check: "items",
			table: "items",
			statement: sql`SELECT count(*)::int AS rows FROM items`,
		},
		{
			check: "app_templates",
			table: "app_templates",
			statement: sql`SELECT count(*)::int AS rows FROM app_templates`,
		},
		{
			check: "widget_events",
			statement: sql`SELECT count(*)::int AS rows, count(item_id)::int AS "withItemId",
				(SELECT count(*)::int FROM pg_constraint
					WHERE conname = 'widget_events_item_id_items_id_fk') AS "itemForeignKeys"
				FROM widget_events`,
		},
	];
}

/** Index entries one logs database may read; more is reported, never scanned. */
const LOG_ROW_LIMIT = 500_000;

/** Widget events in each logs database, read together from the item index. */
export async function readWidgetEventLogCounts(
	partitions: ReadonlyArray<{ binding: string; db: DbQueryClient }>,
	input: { deadline: number },
): Promise<{ rows: LegacyCleanupPreflightRow[]; complete: boolean }> {
	const rows = await Promise.all(
		partitions.map(
			async ({ binding, db }): Promise<LegacyCleanupPreflightRow> => {
				const base = { check: "widget_events", store: binding };
				let timer: ReturnType<typeof setTimeout> | undefined;
				try {
					const read = async () => {
						const partition = await readLogPartition(db);
						const [counted] = await db.all<{
							total: number;
							with_item: number;
						}>(sql`SELECT count(*) AS total, count(item_id) AS with_item
							FROM (SELECT item_id FROM widget_events INDEXED BY idx_widget_events_item LIMIT ${LOG_ROW_LIMIT + 1})`);
						return { partition, counted };
					};
					// D1 has no statement timeout.
					const found = await Promise.race([
						read(),
						new Promise<null>((resolve) => {
							timer = setTimeout(
								() => resolve(null),
								Math.max(0, input.deadline - Date.now()),
							);
						}),
					]);
					if (!found) return { ...base, error: "deadline" };
					const { partition, counted } = found;
					if (!counted || counted.total > LOG_ROW_LIMIT)
						return { ...base, error: "plan_cost" };
					return {
						...base,
						state: partition?.state ?? null,
						rows: counted.total,
						withItemId: counted.with_item,
					};
				} catch (error) {
					console.warn("[production-report] widget event log count failed", {
						binding,
						error: String((error as { cause?: unknown })?.cause ?? error),
					});
					return { ...base, error: "read_failed" };
				} finally {
					clearTimeout(timer);
				}
			},
		),
	);
	return { rows, complete: rows.every((row) => !row.error) };
}
