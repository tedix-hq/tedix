import { and, eq, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { memoryFacts } from "../../schema-pg/tables/memory";

import { withinStatementBudget } from "../../core-store/statement-budget";
import type { DbQueryClient } from "../../query-client";
import { openWorkspaceIds } from "../os-workspaces/workspaces";

import type { RecallScope } from "./recall-types";

export function recallTime(db: object, value: SQL): SQL {
	return sql`CASE WHEN pg_input_is_valid((${value})::text, 'timestamp with time zone') THEN (${value})::timestamptz END`;
}

/**
 * A request instant (the recall clock, a window bound) as one typed parameter.
 * pg_input_is_valid is STABLE, so the guarded form runs again, parsing its type
 * name, for every row a predicate touches. Only a canonical toISOString()
 * value skips the guard; anything else keeps the NULL-on-invalid behavior.
 */
export function recallInstant(db: object, value: string): SQL {
	return isCanonicalInstant(value)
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

/**
 * Leaves out a team rule or learned lesson that no one approved yet, or that a
 * newer one replaced. Reads that rank a bounded number of rows apply it before
 * their limit, so waiting rules never take the place of one in use.
 */
export function notWaitingRule(
	reviewStatus: SQLWrapper = memoryFacts.reviewStatus,
	topicKey: SQLWrapper = memoryFacts.topicKey,
): SQL {
	return sql`NOT (coalesce(${reviewStatus}, '') IN ('pending', 'superseded') AND coalesce(${topicKey}, '') LIKE 'learning-feed:%')`;
}

/** A rule that was in use once: approved, or active from a person's answers. */
export function wasRuleInUse(metadata: SQLWrapper): SQL {
	return sql`coalesce(${metadata} @> '{"memoryAdapterRevisions":[{"review":"approved"}]}'::jsonb OR ${metadata} @> '{"learningFeed":{"autoConfirmed":true}}'::jsonb, false)`;
}

/**
 * Whether what the memory `alias` replaced stays out of use. A rule that was
 * in use keeps it out, also when a newer rule took its place or it waits for
 * approval again; a rule that only ever waited replaced nothing.
 */
export function stillReplaces(alias: SQL): SQL {
	return sql`NOT (coalesce(${alias}.topic_key, '') LIKE 'learning-feed:%' AND ((coalesce(${alias}.review_status, '') = 'pending' AND NOT ${wasRuleInUse(sql`${alias}.metadata`)}) OR (${alias}.review_status = 'superseded' AND coalesce(${alias}.metadata ->> 'onlyWaited', '') = 'true')))`;
}

export function factLookup(): SQL {
	const facts = memoryFacts;
	return sql`${facts}`;
}

/** Archived facts and settled review verdicts, as the date indexes state them. */
export function liveColumns(): SQL {
	const f = memoryFacts;
	return and(
		sql`${f.archivedAt} IS NULL`,
		sql`coalesce(${f.reviewStatus}, '') NOT IN ('restricted','rejected','superseded','stale','disputed')`,
	)!;
}

function inUseColumns(): SQL {
	return and(liveColumns(), notWaitingRule())!;
}

/**
 * Who may see a fact, as one indexed value: '' for the whole organization, the
 * owning tedi for a private fact, null for nobody. Seeking one value lets a
 * bounded read count only facts the asker may see. It must stay identical to
 * the expression in idx_memory_facts_org_audience_time and _until.
 */
export function recallAudience(): SQL {
	const f = memoryFacts;
	return sql`(CASE WHEN ${f.visibility} IN ('org','shared') THEN '' WHEN ${f.visibility} = 'private' THEN ${f.tediId} END)`;
}

/**
 * What this tedi learned in chats the reader can open. The rule for decisions
 * is `decisionReadableBy`; both follow the workspace a record came from.
 */
export function learnedInOpenChat(
	scope: Pick<RecallScope, "tediId" | "chatReader">,
): SQL {
	const f = memoryFacts;
	if (!scope.tediId || !scope.chatReader) return sql`false`;
	const { sessionKey, ...viewer } = scope.chatReader;
	return sql`(${f.visibility} = 'workspace' AND ${f.tediId} = ${scope.tediId} AND (${f.sourceSessionId} = ${sessionKey ?? ""} OR (${f.sourceSessionId} LIKE 'workspace:%' AND split_part(${f.sourceSessionId}, ':', 2) IN ${openWorkspaceIds(viewer)})))`;
}

/** Left out of every read that does not check who can open the chat. */
export function notLearnedInChat(
	visibility: SQLWrapper = memoryFacts.visibility,
): SQL {
	return sql`${visibility} IS DISTINCT FROM 'workspace'`;
}

/**
 * The per-row column checks of eligible(), without time parsing, metadata or
 * edge lookups. Postgres candidate arms apply them before their LIMIT: most
 * organization facts are archived or stale, and ranking those first filled
 * the capped arms with facts the final filter then dropped.
 */
export function eligibleColumns(db: DbQueryClient, scope: RecallScope): SQL {
	const f = memoryFacts;
	return and(
		eq(f.organizationId, scope.organizationId),
		inUseColumns(),
		sql`(${f.visibility} IN ('org','shared') OR (${f.visibility} = 'private' AND ${f.tediId} = ${scope.tediId ?? ""}) OR ${learnedInOpenChat(scope)})`,
		sql`${f.confidence} >= ${scope.minConfidence ?? 0.3}`,
		scope.includeGraphAnchors
			? undefined
			: sql`coalesce(${f.memoryScope}, '') != 'graph' AND coalesce(${f.usePolicy}, '') != 'do_not_inject_automatically'`,
		scope.domainIds?.length
			? sql`${f.domainId} = ANY(${sql.param(scope.domainIds)}::text[])`
			: undefined,
		scope.factTypes?.length
			? sql`${f.factType} = ANY(${sql.param(scope.factTypes)}::text[])`
			: undefined,
	)!;
}

/** A held rule waits for its evidence to be confirmed again. */
export function notHeld(): SQL {
	return sql`coalesce(${memoryFacts.metadata} #>> '{learningFeed,evidence,state}', '') != 'held'`;
}

/** Applied before each arm's LIMIT, and again when hydrating external IDs. */
export function eligible(db: DbQueryClient, scope: RecallScope): SQL {
	return and(eligibleColumns(db, scope), inUseLifecycle(db, scope))!;
}

/** Counts use the endpoint's lifecycle, independent of the caller's recall filters. */
export function inUseFact(db: DbQueryClient, scope: RecallScope): SQL {
	return and(
		eq(memoryFacts.organizationId, scope.organizationId),
		inUseColumns(),
		inUseLifecycle(db, scope),
	)!;
}

/**
 * Seek each endpoint before checking relation types. A single OR let Postgres
 * read all contradictions through idx_memory_edges_type for every recalled fact.
 * Supersedes points from newer to older; contradictions can point either way.
 */
export function recallReplacementEdges(direction: "older" | "newer"): SQL {
	const factId = memoryFacts.id;
	const outgoingTypes =
		direction === "older"
			? sql`('supersedes', 'contradicts')`
			: sql`('contradicts')`;
	const incomingTypes =
		direction === "newer"
			? sql`('supersedes', 'contradicts')`
			: sql`('contradicts')`;
	return sql`(
		SELECT other_id, relation_type FROM (
			SELECT target_fact_id AS other_id, relation_type
			FROM memory_edges WHERE source_fact_id = ${factId} OFFSET 0
		) AS outgoing WHERE relation_type IN ${outgoingTypes}
		UNION ALL
		SELECT other_id, relation_type FROM (
			SELECT source_fact_id AS other_id, relation_type
			FROM memory_edges WHERE target_fact_id = ${factId} OFFSET 0
		) AS incoming WHERE relation_type IN ${incomingTypes}
	) AS edge`;
}

function inUseLifecycle(db: DbQueryClient, scope: RecallScope): SQL {
	const now = scope.now ?? new Date().toISOString();
	const f = memoryFacts;
	return and(
		notHeld(),
		sql`(${f.validTo} IS NULL OR ${recallTime(db, sql`${f.validTo}`)} > ${recallInstant(db, now)})`,
		sql`(${f.validFrom} IS NULL OR ${recallTime(db, sql`${f.validFrom}`)} <= ${recallInstant(db, now)})`,
		sql`(${f.metadata} #>> '{expiresAt}' IS NULL OR ${recallTime(db, sql`${f.metadata} #>> '{expiresAt}'`)} > ${recallInstant(db, now)})`,
		// A rule no one approved hides nothing.
		sql`NOT EXISTS (
			SELECT 1 FROM ${recallReplacementEdges("newer")}
			CROSS JOIN LATERAL (
				SELECT 1 FROM memory_facts newer
				WHERE newer.id = edge.other_id AND newer.organization_id = ${scope.organizationId}
				AND ((edge.relation_type = 'supersedes' AND ${stillReplaces(sql`newer`)})
				OR (edge.relation_type = 'contradicts' AND ${notWaitingRule(sql`newer.review_status`, sql`newer.topic_key`)}
				AND newer.archived_at IS NULL AND (newer.valid_to IS NULL OR ${recallTime(db, sql`newer.valid_to`)} > ${recallInstant(db, now)})
				AND NOT EXISTS (SELECT 1 FROM memory_edges replacement WHERE replacement.relation_type = 'supersedes' AND replacement.source_fact_id = ${f.id} AND replacement.target_fact_id = newer.id)
				AND (${recallTime(db, sql`coalesce(newer.valid_from,newer.created_at)`)}, newer.id) >
					(${recallTime(db, sql`coalesce(${f.validFrom},${f.createdAt})`)}, ${f.id})))
				OFFSET 0
			) AS replacement_fact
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
	if (budgetMs !== undefined && budgetMs <= 0) return [];
	return withinStatementBudget(db, query, budgetMs, {
		serial: true,
		noJit: true,
	});
}
