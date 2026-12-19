import { and, eq, sql, type SQL } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { anyIds, coreStore, jsonRead } from "../../core-store/dialect";
import { withinStatementBudget } from "../../core-store/statement-budget";
import type { DbQueryClient } from "../../query-client";
import { memoryFacts as d1MemoryFacts } from "../../schema/memory-facts";
import type { RecallScope } from "./recall-types";

export function recallTime(db: object, value: SQL): SQL {
	return coreStore(db) === "postgres"
		? sql`CASE WHEN pg_input_is_valid((${value})::text, 'timestamp with time zone') THEN (${value})::timestamptz END`
		: sql`datetime(${value})`;
}

/**
 * A request instant (the recall clock, a window bound) as one typed parameter.
 * pg_input_is_valid is STABLE, so the guarded form runs again, parsing its type
 * name, for every row a predicate touches. Only a canonical toISOString()
 * value skips the guard; anything else keeps the NULL-on-invalid behavior.
 */
export function recallInstant(db: object, value: string): SQL {
	return coreStore(db) === "postgres" && isCanonicalInstant(value)
		? sql`${value}::timestamptz`
		: recallTime(db, sql`${value}`);
}

function isCanonicalInstant(value: string): boolean {
	const time = Date.parse(value);
	return (
		/^\d{4}-/.test(value) &&
		Number.isFinite(time) &&
		new Date(time).toISOString() === value
	);
}

export function factLookup(db: object): SQL {
	const facts = coreTable(db, d1MemoryFacts);
	return coreStore(db) === "postgres"
		? sql`${facts}`
		: sql`${facts} INDEXED BY sqlite_autoindex_memory_facts_1`;
}

/**
 * The per-row column checks of eligible(), without time parsing, metadata or
 * edge lookups. Postgres candidate arms apply them before their LIMIT: most
 * organization facts are archived or stale, and ranking those first filled
 * the capped arms with facts the final filter then dropped.
 */
export function eligibleColumns(db: DbQueryClient, scope: RecallScope): SQL {
	const f = coreTable(db, d1MemoryFacts);
	return and(
		eq(f.organizationId, scope.organizationId),
		sql`${f.archivedAt} IS NULL`,
		sql`coalesce(${f.reviewStatus}, '') NOT IN ('restricted','rejected','superseded','stale','disputed')`,
		sql`(${f.visibility} IN ('org','shared') OR (${f.visibility} = 'private' AND ${f.tediId} = ${scope.tediId ?? ""}))`,
		sql`${f.confidence} >= ${scope.minConfidence ?? 0.3}`,
		scope.includeGraphAnchors
			? undefined
			: sql`coalesce(${f.memoryScope}, '') != 'graph' AND coalesce(${f.usePolicy}, '') != 'do_not_inject_automatically'`,
		scope.domainIds?.length
			? anyIds(db, f.domainId, scope.domainIds)
			: undefined,
		scope.factTypes?.length
			? anyIds(db, f.factType, scope.factTypes)
			: undefined,
	)!;
}

/** Applied before each arm's LIMIT, and again when hydrating external IDs. */
export function eligible(db: DbQueryClient, scope: RecallScope): SQL {
	const memoryFacts = coreTable(db, d1MemoryFacts);
	const now = scope.now ?? new Date().toISOString();
	const f = memoryFacts;
	return and(
		eligibleColumns(db, scope),
		sql`coalesce(${jsonRead(db, f.metadata, ["learningFeed", "evidence", "state"])}, '') != 'held'`,
		sql`(${f.validTo} IS NULL OR ${recallTime(db, sql`${f.validTo}`)} > ${recallInstant(db, now)})`,
		sql`(${f.validFrom} IS NULL OR ${recallTime(db, sql`${f.validFrom}`)} <= ${recallInstant(db, now)})`,
		sql`(${jsonRead(db, f.metadata, ["expiresAt"])} IS NULL OR ${recallTime(db, jsonRead(db, f.metadata, ["expiresAt"]))} > ${recallInstant(db, now)})`,
		// Edge direction is newer/source -> older/target for supersedes. For a
		// contradiction either direction is allowed; actual validity time wins.
		// NOT INDEXED preserves rowid seeks from the incident-edge list; otherwise
		// selective relation estimates can make SQLite walk the type index instead.
		sql`NOT EXISTS (
			SELECT 1 FROM ${coreStore(db) === "postgres" ? sql`memory_edges e CROSS JOIN memory_facts newer` : sql`memory_edges e NOT INDEXED CROSS JOIN memory_facts newer INDEXED BY sqlite_autoindex_memory_facts_1`}
			WHERE ${
				coreStore(db) === "postgres"
					? sql`(e.source_fact_id = ${f.id} OR e.target_fact_id = ${f.id})
						AND e.relation_type IN ('supersedes', 'contradicts')`
					: sql`e.rowid IN (
				SELECT rowid FROM memory_edges INDEXED BY sqlite_autoindex_memory_edges_2 WHERE source_fact_id = ${f.id}
				UNION SELECT rowid FROM memory_edges INDEXED BY idx_memory_edges_target WHERE target_fact_id = ${f.id}
			)`
			}
			AND newer.organization_id = ${scope.organizationId}
			AND newer.id = CASE WHEN e.target_fact_id = ${f.id} THEN e.source_fact_id ELSE e.target_fact_id END
			AND ((e.relation_type = 'supersedes' AND e.target_fact_id = ${f.id})
			OR (e.relation_type = 'contradicts'
			AND newer.archived_at IS NULL AND (newer.valid_to IS NULL OR ${recallTime(db, sql`newer.valid_to`)} > ${recallInstant(db, now)})
			AND NOT EXISTS (SELECT 1 FROM memory_edges replacement WHERE replacement.relation_type = 'supersedes' AND replacement.source_fact_id = ${f.id} AND replacement.target_fact_id = newer.id)
			AND (${recallTime(db, sql`coalesce(newer.valid_from,newer.created_at)`)} > ${recallTime(db, sql`coalesce(${f.validFrom},${f.createdAt})`)}
			OR (${recallTime(db, sql`coalesce(newer.valid_from,newer.created_at)`)} = ${recallTime(db, sql`coalesce(${f.validFrom},${f.createdAt})`)} AND newer.id > ${f.id}))))
		)`,
	)!;
}

// Keep expensive ranking and expansion on bounded inputs. The result limit
// stays at 40 per arm so the fusion and hydration callers see the same shape.
export const POSTGRES_RECALL_CANDIDATES = 128;
/**
 * Index rows an arm reads before checking eligibility columns. A LIMIT after
 * those filters bounds only the rows kept, so a date window or term held
 * mostly by private, stale or graph facts was read to its end. Both arms
 * kept stopping at their budget on 18 Dec 2026.
 */
export const POSTGRES_RECALL_POOL = 4 * POSTGRES_RECALL_CANDIDATES;

/**
 * Run one recall statement within `budgetMs` on Postgres. Recall callers stop
 * waiting at their budget, but the statement kept running and held the
 * request's connection: on 14 Dec 2026 abandoned recall arms ran for 11 s and
 * the search's own follow-up writes timed out waiting for a connection.
 * Recall statements read bounded rows, so JIT compilation cannot pay off: with
 * it forced on, compiling the lexical statement took 0.7-1.2 s on a local
 * Postgres 17, past the arm budget, and the read itself 10-20 ms.
 */
export async function withinBudget<T>(
	db: DbQueryClient,
	query: Parameters<DbQueryClient["batch"]>[0][number] & PromiseLike<T[]>,
	budgetMs: number | undefined,
): Promise<T[]> {
	if (budgetMs !== undefined && budgetMs <= 0 && coreStore(db) === "postgres")
		return [];
	return withinStatementBudget(db, query, budgetMs, {
		serial: true,
		noJit: true,
	});
}
