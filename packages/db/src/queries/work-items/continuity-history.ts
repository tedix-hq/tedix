import {
	and,
	asc,
	exists,
	inArray,
	notExists,
	lte,
	desc,
	eq,
	gt,
	gte,
	isNull,
	isNotNull,
	lt,
	or,
	type SQL,
	sql,
} from "drizzle-orm";
import {
	type AnySQLiteColumn,
	type SQLiteTable,
} from "drizzle-orm/sqlite-core";
import { coreTable } from "../../core-store/client";
import { coreStore } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import {
	anyOsGadgetExecution,
	osGadgetExecutions as d1OsGadgetExecutions,
	osWorkspaceProjects as d1OsWorkspaceProjects,
} from "../../schema/os-workspaces";
import {
	anyWorkAgentSessionReport,
	workAgentSessions as d1WorkAgentSessions,
} from "../../schema/work-agent-sessions";
import {
	workItems as d1WorkItems,
	workAttempts as d1WorkAttempts,
} from "../../schema/work-items";
import { projects as d1Projects } from "../../schema/projects";
import { tediObjectives as d1TediObjectives } from "../../schema/tedi-objectives";
import { tedis as d1Tedis } from "../../schema/tedis";
import { skillRuns as d1SkillRuns } from "../../schema/cognitive";
import {
	CONTINUITY_SCOPE_BATCH_SIZE,
	CONTINUITY_SCOPES_PER_STATEMENT,
	CONTINUITY_WORK_ITEMS_PER_STATEMENT,
	type ContinuityScope,
	type ContinuityScopeSlice,
	type ContinuitySliceParams,
	stallAlias,
} from "./stall-recovery";

/**
 * Materialize a bounded scope page and a bounded slice of its Work once.
 * Correlated history scans per scope saturated D1 when Attention polling
 * repeated this inventory. CROSS JOIN keeps the page outside indexed history
 * lookups; SQLite must not scan runtime history to build an automatic index.
 * Joins retain tenant scope.
 *
 * `workEnd` is the rowid of the last Work Item this statement may read for the
 * scope, or NULL when the slice reaches the scope's end. The two Work indexes
 * are named because both end in the rowid, which lets SQLite walk one scope's
 * Work in rowid order and stop at the limit; any other index would read the
 * whole scope for every slice.
 *
 * The Attempt index is named too. `uniq_work_attempt_number` and
 * `idx_work_attempt_org_item_started` both start with the organization and the
 * Work Item, so SQLite rates them equal for this read and its pick would
 * otherwise follow index creation order and statistics.
 */
// Raw: needs AS MATERIALIZED CTEs and CROSS JOIN join-order pinning, which Drizzle cannot emit.
export function readContinuityScopeSlice(
	db: DbQueryClient,
	{
		after,
		orgId,
		environment,
		scopeLimit,
		only,
		workAfter,
		workLimit,
		recoveryOnly = false,
	}: ContinuitySliceParams,
): Promise<ContinuityScopeSlice[]> {
	if (coreStore(db) === "postgres")
		return readContinuityScopeSlicePostgres(db, {
			after,
			orgId,
			environment,
			scopeLimit,
			only,
			workAfter,
			workLimit,
			recoveryOnly,
		});
	const onlyProject = only?.startsWith("project:") ? only.slice(8) : undefined;
	const onlyObjective = only?.startsWith("objective:")
		? only.slice(10)
		: undefined;
	const pastWorkAfter = (column: string) =>
		workAfter === null
			? sql``
			: sql`AND ${sql.identifier(column)}.rowid > ${workAfter}`;
	return db.all<ContinuityScopeSlice>(sql`
 WITH project_page AS MATERIALIZED (
 SELECT 'project:' || p.id AS key, p.id, p.org_id AS orgId, 'project' AS kind, p.name,
 CASE WHEN json_type(p.metadata, '$.continuity') = 'object' THEN json_extract(p.metadata, '$.continuity') END AS policy, p.created_at AS createdAt,
 coalesce(p.lead_tedi_id, o.tedi_id) AS owner, p.objective_id AS objectiveId
 FROM projects p LEFT JOIN tedi_objectives o ON o.id = p.objective_id AND o.org_id = p.org_id AND o.status = 'active'
  WHERE p.status = 'active'
  ${
		recoveryOnly
			? sql`AND (json_type(p.metadata, '$.continuity') = 'object' OR EXISTS (
  SELECT 1 FROM work_items w WHERE w.org_id = p.org_id AND w.project_id = p.id AND w.disposition IN ('proposed','accepted')
  ))`
			: sql``
	}
 AND p.id > ${after.startsWith("project:") ? after.slice(8) : ""}
 ${after && !after.startsWith("project:") && after > "project:" ? sql`AND p.id < ${""}` : sql``}
 ${only === undefined ? sql`` : onlyProject === undefined ? sql`AND p.id < ${""}` : sql`AND p.id = ${onlyProject}`}
 ${orgId !== undefined ? sql`AND p.org_id = ${orgId}` : sql``}
 ORDER BY p.id LIMIT ${scopeLimit}
 ), objective_page AS MATERIALIZED (
 SELECT 'objective:' || o.id, o.id, o.org_id, 'objective', o.title,
 CASE WHEN json_type(o.gate_config, '$.continuity') = 'object' THEN json_extract(o.gate_config, '$.continuity') END, o.created_at,
 o.tedi_id, o.id
  FROM tedi_objectives o WHERE o.status = 'active'
  ${
		recoveryOnly
			? sql`AND (json_type(o.gate_config, '$.continuity') = 'object' OR EXISTS (
  SELECT 1 FROM work_items w WHERE w.org_id = o.org_id AND w.objective_id = o.id AND w.disposition IN ('proposed','accepted')
  ))`
			: sql``
	}
 AND o.id > ${after.startsWith("objective:") ? after.slice(10) : ""}
 ${after && !after.startsWith("objective:") && after > "objective:" ? sql`AND o.id < ${""}` : sql``}
 ${only === undefined ? sql`` : onlyObjective === undefined ? sql`AND o.id < ${""}` : sql`AND o.id = ${onlyObjective}`}
 ${orgId !== undefined ? sql`AND o.org_id = ${orgId}` : sql``}
 AND NOT EXISTS (SELECT 1 FROM projects p WHERE p.org_id = o.org_id AND p.objective_id = o.id AND p.status = 'active')
 ORDER BY o.id LIMIT ${scopeLimit}
 ), scopes AS (
 SELECT * FROM project_page UNION ALL SELECT * FROM objective_page
 ), scope_page AS MATERIALIZED (
 SELECT * FROM scopes ORDER BY key LIMIT ${scopeLimit}
 ), page AS MATERIALIZED (
 SELECT s.*, CASE s.kind
 WHEN 'project' THEN (SELECT x.rowid FROM work_items x INDEXED BY idx_work_items_project
 WHERE x.project_id = s.id ${pastWorkAfter("x")} ORDER BY x.rowid LIMIT 1 OFFSET ${workLimit - 1})
 ELSE (SELECT x.rowid FROM work_items x INDEXED BY idx_work_items_org_objective
 WHERE x.org_id = s.orgId AND x.objective_id = s.id ${pastWorkAfter("x")} ORDER BY x.rowid LIMIT 1 OFFSET ${workLimit - 1})
 END AS workEnd
 FROM scope_page s
 ), scope_work AS MATERIALIZED (
 SELECT s.key, w.id AS workItemId, w.org_id AS orgId, w.disposition
 FROM page s CROSS JOIN work_items w INDEXED BY idx_work_items_project
 ON w.project_id = s.id ${pastWorkAfter("w")} AND w.rowid <= coalesce(s.workEnd, 9223372036854775807) AND w.org_id = s.orgId
 WHERE s.kind = 'project'
 UNION ALL
 SELECT s.key, w.id, w.org_id, w.disposition
 FROM page s CROSS JOIN work_items w INDEXED BY idx_work_items_org_objective
 ON w.org_id = s.orgId AND w.objective_id = s.id ${pastWorkAfter("w")} AND w.rowid <= coalesce(s.workEnd, 9223372036854775807)
 WHERE s.kind = 'objective'
 ), work_counts AS (
 SELECT key, sum(disposition IN ('proposed','accepted')) AS pendingCount FROM scope_work GROUP BY key
 ), attempt_activity AS MATERIALIZED (
 SELECT w.key, max(julianday(coalesce(a.finished_at, a.heartbeat_at, a.started_at))) AS activity,
 sum(a.outcome = 'failed' AND w.disposition NOT IN ('completed','cancelled')) AS failedCount
 FROM scope_work w CROSS JOIN work_attempts a INDEXED BY uniq_work_attempt_number ON a.work_item_id = w.workItemId AND a.org_id = w.orgId GROUP BY w.key
 ), activity AS (
 SELECT key, activity FROM attempt_activity
 UNION ALL
 SELECT w.key, max(julianday(CASE WHEN r.status IN ('completed','failed','canceled') THEN coalesce(r.completed_at, r.started_at) ELSE coalesce(r.last_reconciled_at, r.started_at) END))
 FROM scope_work w CROSS JOIN skill_runs r ON r.work_item_id = w.workItemId AND r.organization_id = w.orgId
 WHERE r.runtime_environment = ${environment} GROUP BY w.key
 ), latest_activity AS (
 SELECT key, max(activity) AS activity FROM activity GROUP BY key
 )
 SELECT s.key, s.id, s.orgId, s.kind, s.name, s.policy, strftime('%Y-%m-%dT%H:%M:%fZ', s.createdAt) AS createdAt,
 coalesce(t.id, c.id) AS tediId, coalesce(t.slug, c.slug) AS slug, (t.id IS NOT NULL) AS hasOwner,
 strftime('%Y-%m-%dT%H:%M:%fZ', max(julianday(s.createdAt), coalesce(l.activity, julianday(s.createdAt)))) AS lastActivityAt,
 coalesce(w.pendingCount, 0) AS pendingCount, coalesce(a.failedCount, 0) AS failedCount, s.workEnd, s.objectiveId
 FROM page s LEFT JOIN tedis t ON t.id = s.owner AND t.organization_id = s.orgId AND t.status = 'active'
 LEFT JOIN tedis c ON c.id = json_extract(s.policy, '$.coordinatorTediId') AND c.organization_id = s.orgId AND c.status = 'active'
 LEFT JOIN latest_activity l ON l.key = s.key
 LEFT JOIN work_counts w ON w.key = s.key
 LEFT JOIN attempt_activity a ON a.key = s.key
 ORDER BY s.key
 `);
}

/** Latest activity that does not hang off Work Items, in the inventory's timestamp text. */
interface ContinuityHistoryRow {
	source: "session" | "link" | "workspace";
	/** Scope key, on `session` and `link` rows. */
	key: string | null;
	orgId: string | null;
	/** Workspace id on `link` and `workspace` rows, objective id on `objective` rows. */
	id: string | null;
	/** Latest session report, execution completion or task update. */
	activity: string | null;
	/** Latest start among executions not completed, or tasks never updated. */
	startedActivity: string | null;
}

/** The later of two inventory timestamps, either of which may be missing. */
export const laterActivity = (a: string | null, b: string | null) =>
	a === null ? b : b === null || a > b ? a : b;

/** Shared history already read for this page: owner to its latest activity. */
export type ContinuityHistorySeen = Map<string, string | null>;

/** The owner of shared history, as the JSON pair the statement compares against. */
export const historyOwner = (orgId: string, id: string) =>
	JSON.stringify([orgId, id]);

/**
 * The latest time in one timestamp column among the rows `scope` selects, as
 * a Julian day, or NULL when there is none: what `max(julianday(column))` over
 * all of those rows returns, read from the end of an index on the scope's
 * columns followed by this one.
 *
 * The end of the index is the latest timestamp as text. That is the latest
 * time only among timestamps of one shape, and these columns hold two:
 * `2026-11-17T09:00:00.000Z` from the API and `2026-11-17 09:00:00` from SQL
 * defaults. Both begin with the UTC date, so the last text names the last day,
 * and the latest timestamp of each format on that day is compared as a time.
 */
function latestInIndex<
	Column extends string,
	Table extends Record<Column, AnySQLiteColumn> & SQLiteTable,
>(
	db: DbQueryClient,
	table: Table,
	name: string,
	column: Column,
	/** The index's own condition, which a read must state to be given it. */
	indexed: SQL,
	scope: (table: Table) => SQL | undefined,
): SQL {
	// The aliases differ from `table` in name only.
	const rows = stallAlias(db, table, name) as unknown as Table;
	const top = stallAlias(db, table, `${name}_top`) as unknown as Table;
	const lastDay = db
		.select({ day: sql`substr(${top[column]}, 1, 10)`.as("day") })
		.from(top as SQLiteTable)
		.where(
			and(
				scope(top),
				coreStore(db) === "d1" ? indexed : isNotNull(top[column]),
			),
		)
		.orderBy(desc(top[column]))
		.limit(1);
	// Aggregating the whole last day can still read hundreds of thousands of
	// rows. Each format sorts chronologically, so seek its last row instead.
	const latest = (separator: string, end: string) =>
		db
			.select({ value: rows[column] })
			.from(rows as SQLiteTable)
			.where(
				and(
					scope(rows),
					coreStore(db) === "d1" ? indexed : undefined,
					gte(rows[column], sql`(${lastDay}) || ${separator}`),
					lt(rows[column], sql`(${lastDay}) || ${end}`),
				),
			)
			.orderBy(desc(rows[column]))
			.limit(1);
	return coreStore(db) === "d1"
		? sql`(SELECT max(julianday(value)) FROM (
  SELECT (${latest("T", "U")}) AS value UNION ALL SELECT (${latest(" ", "!")}) AS value
 ))`
		: sql`(SELECT max(${continuityPgTime(sql`value`)}) FROM (
  SELECT (${latest("T", "U")}) AS value UNION ALL SELECT (${latest(" ", "!")}) AS value
 ) history_times)`;
}

/**
 * Agent sessions and gadget executions of a few scopes, in a statement
 * apart from their Work. A workspace linked to several projects is read once: `seenWorkspaces` names the ones an earlier statement of the
 * same page already read; this statement skips them.
 *
 * Only the latest activity is wanted, so each history is read from the end of
 * an index that ends in its timestamp (see `latestInIndex`), not row by row.
 *
 * The scopes travel as one JSON array, `[key, orgId, kind, id, objectiveId]`
 * each.
 */
export function readContinuityHistory(
	db: DbQueryClient,
	scopes: ContinuityScopeSlice[],
	environment: string,
	seenWorkspaces: ContinuityHistorySeen,
): Promise<ContinuityHistoryRow[]> {
	const osGadgetExecutions = coreTable(db, d1OsGadgetExecutions);
	const osWorkspaceProjects = coreTable(db, d1OsWorkspaceProjects);
	const workAgentSessions = coreTable(db, d1WorkAgentSessions);
	const page = JSON.stringify(
		scopes.map((scope) => [
			scope.key,
			scope.orgId,
			scope.kind,
			scope.id,
			scope.objectiveId,
		]),
	);
	const scopePage = () =>
		coreStore(db) === "d1"
			? sql`json_each(${page}) AS s`
			: sql`jsonb_array_elements(${page}::text::jsonb) AS s`;
	const key = sql<string>`${coreStore(db) === "d1" ? sql`json_extract(s.value, '$[0]')` : sql`s.value ->> 0`}`;
	const orgId = sql<string>`${coreStore(db) === "d1" ? sql`json_extract(s.value, '$[1]')` : sql`s.value ->> 1`}`;
	const isProject = sql`${coreStore(db) === "d1" ? sql`json_extract(s.value, '$[2]')` : sql`s.value ->> 2`} = 'project'`;
	const id = sql<string>`${coreStore(db) === "d1" ? sql`json_extract(s.value, '$[3]')` : sql`s.value ->> 3`}`;
	const unseen = (owners: ContinuityHistorySeen, org: SQL, owner: SQL) =>
		coreStore(db) === "d1"
			? sql`NOT EXISTS (SELECT 1 FROM json_each(${`[${[...owners.keys()].join(",")}]`}) AS v
 WHERE json_extract(v.value, '$[0]') = ${org} AND json_extract(v.value, '$[1]') = ${owner})`
			: sql`NOT EXISTS (SELECT 1 FROM jsonb_array_elements(${`[${[...owners.keys()].join(",")}]`}::text::jsonb) AS v WHERE v.value ->> 0 = ${org} AND v.value ->> 1 = ${owner})`;
	const none = () => sql<string | null>`NULL`;
	const timestamp = (julian: SQL) =>
		coreStore(db) === "d1"
			? sql<string | null>`strftime('%Y-%m-%dT%H:%M:%fZ', ${julian})`
			: continuityPgTimestamp(julian);

	const p = stallAlias(db, osWorkspaceProjects, "p");
	const linked = and(
		isProject,
		eq(p.organizationId, orgId),
		eq(p.projectId, id),
		eq(p.status, "active"),
	);
	const workspaces = db
		.selectDistinct({
			orgId: p.organizationId,
			workspaceId: p.workspaceId,
		})
		.from(scopePage())
		.crossJoin(p)
		.where(
			and(
				linked,
				unseen(seenWorkspaces, sql`${p.organizationId}`, sql`${p.workspaceId}`),
			),
		)
		.as("u");

	// An execution counts at its completion, or at its start while it has none.
	const ofWorkspace = (g: typeof osGadgetExecutions) =>
		and(
			eq(g.organizationId, workspaces.orgId),
			eq(g.workspaceId, workspaces.workspaceId),
			eq(g.runtimeEnvironment, environment),
		);
	// Every scope and workspace read returns a row; one with no
	// history has no activity in it.
	return db
		.select({
			source: sql<ContinuityHistoryRow["source"]>`'session'`.as("source"),
			key: sql<string | null>`${key}`.as("key"),
			orgId: none().as("orgId"),
			id: none().as("id"),
			activity: timestamp(
				latestInIndex(
					db,
					workAgentSessions,
					"l",
					"lastEventAt",
					anyWorkAgentSessionReport,
					(l) => and(eq(l.organizationId, orgId), eq(l.projectId, id)),
				),
			).as("activity"),
			startedActivity: none().as("startedActivity"),
		})
		.from(scopePage())
		.where(isProject)
		.unionAll(
			db
				.select({
					source: sql<ContinuityHistoryRow["source"]>`'link'`.as("source"),
					key: sql<string | null>`${key}`.as("key"),
					orgId: sql<string | null>`${p.organizationId}`.as("orgId"),
					id: sql<string | null>`${p.workspaceId}`.as("id"),
					activity: none().as("activity"),
					startedActivity: none().as("startedActivity"),
				})
				.from(scopePage())
				.crossJoin(p)
				.where(linked),
		)
		.unionAll(
			db
				.select({
					source: sql<ContinuityHistoryRow["source"]>`'workspace'`.as("source"),
					key: none().as("key"),
					orgId: sql<string | null>`${workspaces.orgId}`.as("orgId"),
					id: sql<string | null>`${workspaces.workspaceId}`.as("id"),
					activity: timestamp(
						latestInIndex(
							db,
							osGadgetExecutions,
							"g",
							"completedAt",
							anyOsGadgetExecution,
							ofWorkspace,
						),
					).as("activity"),
					startedActivity: timestamp(
						latestInIndex(
							db,
							osGadgetExecutions,
							"o",
							"createdAt",
							anyOsGadgetExecution,
							(o) => and(ofWorkspace(o), isNull(o.completedAt)),
						),
					).as("startedActivity"),
				})
				.from(workspaces),
		);
}

/**
 * One page of up to CONTINUITY_SCOPE_BATCH_SIZE scopes after `after`, in key
 * order, with each scope's counts and latest activity over all of its history.
 *
 * The page is read in several short statements instead of one long one: a few
 * scopes at a time, and a scope with more Work than one statement may read is
 * continued in rowid order until its last Work Item. Every Work Item is read
 * exactly once, counts add up and the latest activity is the latest of the
 * slices (the timestamps share one fixed-width format, so the later text is
 * the later time). History that does not hang off Work Items (agent sessions,
 * gadget executions, tedi tasks) is read by one more statement per few scopes;
 * the gadget executions of a workspace and the tedi tasks of an objective are
 * read once per page, however many of the page's projects share them. The
 * result is what the single statement returned; only the statements are no
 * longer one snapshot, as two pages never were.
 */
export async function listContinuityScopes(
	db: DbQueryClient,
	after = "",
	orgId?: string,
	environment = "production",
): Promise<ContinuityScope[]> {
	const scopes: ContinuityScope[] = [];
	const workspaceActivity: ContinuityHistorySeen = new Map();
	let cursor = after;
	while (scopes.length < CONTINUITY_SCOPE_BATCH_SIZE) {
		const scopeLimit = Math.min(
			CONTINUITY_SCOPES_PER_STATEMENT,
			CONTINUITY_SCOPE_BATCH_SIZE - scopes.length,
		);
		const slices = await readContinuityScopeSlice(db, {
			after: cursor,
			orgId,
			environment,
			scopeLimit,
			workAfter: null,
			workLimit: Math.floor(
				CONTINUITY_WORK_ITEMS_PER_STATEMENT / CONTINUITY_SCOPES_PER_STATEMENT,
			),
		});
		if (slices.length === 0) break;

		// Latest activity outside Work, per scope key.
		const history = new Map<string, Array<string | null>>();
		const note = (key: string, activity: string | null) =>
			history.set(key, [...(history.get(key) ?? []), activity]);
		const links: Array<{ key: string; owner: string }> = [];
		for (const row of await readContinuityHistory(
			db,
			slices,
			environment,
			workspaceActivity,
		)) {
			if (row.source === "session") note(row.key!, row.activity);
			else if (row.source === "link")
				links.push({ key: row.key!, owner: historyOwner(row.orgId!, row.id!) });
			else
				workspaceActivity.set(
					historyOwner(row.orgId!, row.id!),
					laterActivity(row.activity, row.startedActivity),
				);
		}
		// A workspace is not read again for this page, whether or
		// not it had history.
		for (const { key, owner } of links) {
			if (!workspaceActivity.has(owner)) workspaceActivity.set(owner, null);
			note(key, workspaceActivity.get(owner)!);
		}
		if (coreStore(db) === "postgres") {
			const byKey = new Map(slices.map((scope) => [scope.key, scope]));
			let pending = slices.filter((scope) => scope.workEnd !== null);
			while (pending.length) {
				const more = await readContinuityScopeSlicePostgres(db, {
					after: "",
					orgId,
					environment,
					scopeLimit: pending.length,
					workAfter: null,
					workLimit: Math.floor(
						CONTINUITY_WORK_ITEMS_PER_STATEMENT / pending.length,
					),
					continuations: pending,
				});
				const active = new Set(more.map((scope) => scope.key));
				for (const scope of pending)
					if (!active.has(scope.key)) byKey.get(scope.key)!.workEnd = null;
				for (const next of more) {
					const scope = byKey.get(next.key)!;
					scope.pendingCount += next.pendingCount;
					scope.failedCount += next.failedCount;
					scope.lastActivityAt = laterActivity(
						scope.lastActivityAt,
						next.lastActivityAt,
					)!;
					scope.workEnd = next.workEnd;
				}
				pending = more.filter((scope) => scope.workEnd !== null);
			}
		}
		for (const { workEnd, objectiveId: _objectiveId, ...scope } of slices) {
			for (const activity of history.get(scope.key) ?? [])
				if (activity !== null && activity > scope.lastActivityAt)
					scope.lastActivityAt = activity;
			let workAfter = workEnd;
			while (workAfter !== null) {
				const [more] = await readContinuityScopeSlice(db, {
					after: "",
					orgId,
					environment,
					scopeLimit: 1,
					only: scope.key,
					workAfter,
					workLimit: CONTINUITY_WORK_ITEMS_PER_STATEMENT,
				});
				// The scope stopped being active between statements; keep what was read.
				if (!more) break;
				scope.pendingCount += more.pendingCount;
				scope.failedCount += more.failedCount;
				if (more.lastActivityAt > scope.lastActivityAt)
					scope.lastActivityAt = more.lastActivityAt;
				workAfter = more.workEnd;
			}
			scopes.push(scope);
		}
		if (slices.length < scopeLimit) break;
		cursor = slices.at(-1)!.key;
	}
	return scopes;
}

function continuityPgTime(value: SQL): SQL {
	return sql`CASE WHEN pg_input_is_valid(${value}::text, 'timestamp with time zone') THEN
 CASE WHEN ${value}::text ~ '(Z|[+-][0-9]{2}:[0-9]{2})$' THEN ${value}::timestamptz ELSE ${value}::timestamp AT TIME ZONE 'UTC' END END`;
}
function continuityPgTimestamp(value: SQL) {
	return sql<
		string | null
	>`to_char(${value} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
}

function readContinuityScopeSlicePostgres(
	db: DbQueryClient,
	{
		after,
		orgId,
		environment,
		scopeLimit,
		only,
		workAfter,
		workLimit,
		recoveryOnly = false,
		continuations,
	}: ContinuitySliceParams & { continuations?: ContinuityScopeSlice[] },
): Promise<ContinuityScopeSlice[]> {
	const projects = coreTable(db, d1Projects);
	const objectives = coreTable(db, d1TediObjectives);
	const work = coreTable(db, d1WorkItems);
	const attempts = coreTable(db, d1WorkAttempts);
	const runs = coreTable(db, d1SkillRuns);
	const tedis = coreTable(db, d1Tedis);
	const policy = (column: SQL) =>
		sql<
			string | null
		>`CASE WHEN jsonb_typeof(${column}->'continuity')='object' THEN (${column}->'continuity')::text END`;
	const scopeCursor = (
		kind: "project" | "objective",
		column: AnySQLiteColumn,
	) =>
		and(
			gt(
				column,
				after.startsWith(`${kind}:`) ? after.slice(kind.length + 1) : "",
			),
			after && !after.startsWith(`${kind}:`) && after > `${kind}:`
				? lt(column, "")
				: undefined,
			only === undefined
				? undefined
				: only.startsWith(`${kind}:`)
					? eq(column, only.slice(kind.length + 1))
					: lt(column, ""),
		);
	const projectPage = db.$with("project_page").as(
		db
			.select({
				key: sql<string>`'project:' || ${projects.id}`.as("key"),
				id: projects.id,
				orgId: projects.orgId,
				kind: sql<"project" | "objective">`'project'`.as("kind"),
				name: projects.name,
				policy: policy(sql`${projects.metadata}`).as("policy"),
				createdAt: projects.createdAt,
				owner: sql<
					string | null
				>`coalesce(${projects.leadTediId},${objectives.tediId})`.as("owner"),
				objectiveId: projects.objectiveId,
			})
			.from(projects)
			.leftJoin(
				objectives,
				and(
					eq(objectives.id, projects.objectiveId),
					eq(objectives.orgId, projects.orgId),
					eq(objectives.status, "active"),
				),
			)
			.where(
				and(
					eq(projects.status, "active"),
					scopeCursor("project", projects.id),
					orgId === undefined ? undefined : eq(projects.orgId, orgId),
					recoveryOnly
						? or(
								sql`jsonb_typeof(${projects.metadata}->'continuity')='object'`,
								exists(
									db
										.select({ id: work.id })
										.from(work)
										.where(
											and(
												eq(work.orgId, projects.orgId),
												eq(work.projectId, projects.id),
												inArray(work.disposition, ["proposed", "accepted"]),
											),
										),
								),
							)
						: undefined,
				),
			)
			.orderBy(asc(projects.id))
			.limit(scopeLimit),
	);
	const objectivePage = db.$with("objective_page").as(
		db
			.select({
				key: sql<string>`'objective:' || ${objectives.id}`.as("key"),
				id: objectives.id,
				orgId: objectives.orgId,
				kind: sql<"project" | "objective">`'objective'`.as("kind"),
				name: objectives.title,
				policy: policy(sql`${objectives.gateConfig}`).as("policy"),
				createdAt: objectives.createdAt,
				owner: sql<string | null>`${objectives.tediId}`.as("owner"),
				objectiveId: sql<string | null>`${objectives.id}`.as("objectiveId"),
			})
			.from(objectives)
			.where(
				and(
					eq(objectives.status, "active"),
					scopeCursor("objective", objectives.id),
					orgId === undefined ? undefined : eq(objectives.orgId, orgId),
					notExists(
						db
							.select({ id: projects.id })
							.from(projects)
							.where(
								and(
									eq(projects.orgId, objectives.orgId),
									eq(projects.objectiveId, objectives.id),
									eq(projects.status, "active"),
								),
							),
					),
					recoveryOnly
						? or(
								sql`jsonb_typeof(${objectives.gateConfig}->'continuity')='object'`,
								exists(
									db
										.select({ id: work.id })
										.from(work)
										.where(
											and(
												eq(work.orgId, objectives.orgId),
												eq(work.objectiveId, objectives.id),
												inArray(work.disposition, ["proposed", "accepted"]),
											),
										),
								),
							)
						: undefined,
				),
			)
			.orderBy(asc(objectives.id))
			.limit(scopeLimit),
	);
	const scopes = db
		.$with("scopes")
		.as(
			db.select().from(projectPage).unionAll(db.select().from(objectivePage)),
		);
	const continuationPage = JSON.stringify(
		continuations?.map((scope) => ({
			key: scope.key,
			id: scope.id,
			orgId: scope.orgId,
			kind: scope.kind,
			name: scope.name,
			policy: scope.policy,
			createdAt: scope.createdAt,
			owner: scope.hasOwner ? scope.tediId : null,
			objectiveId: scope.objectiveId,
			workAfter: scope.workEnd,
		})) ?? [],
	);
	const records = sql`jsonb_to_recordset(${continuationPage}::text::jsonb) AS c(key text,id text,"orgId" text,kind text,name text,policy text,"createdAt" text,owner text,"objectiveId" text,"workAfter" text)`;
	const continuationSelection = {
		key: sql<string>`c.key`.as("key"),
		id: sql<string>`c.id`.as("id"),
		orgId: sql<string>`c."orgId"`.as("orgId"),
		kind: sql<"project" | "objective">`c.kind`.as("kind"),
		name: sql<string>`c.name`.as("name"),
		policy: sql<string | null>`c.policy`.as("policy"),
		createdAt: sql<string>`c."createdAt"`.as("createdAt"),
		owner: sql<string | null>`c.owner`.as("owner"),
		objectiveId: sql<string | null>`c."objectiveId"`.as("objectiveId"),
		workAfter: sql<string | null>`c."workAfter"`.as("workAfter"),
	};
	const continued = db
		.select(continuationSelection)
		.from(records)
		.where(
			or(
				and(
					eq(sql`c.kind`, "project"),
					exists(
						db
							.select({ id: projects.id })
							.from(projects)
							.where(
								and(
									eq(projects.id, sql`c.id`),
									eq(projects.orgId, sql`c."orgId"`),
									eq(projects.status, "active"),
								),
							),
					),
				),
				and(
					eq(sql`c.kind`, "objective"),
					exists(
						db
							.select({ id: objectives.id })
							.from(objectives)
							.where(
								and(
									eq(objectives.id, sql`c.id`),
									eq(objectives.orgId, sql`c."orgId"`),
									eq(objectives.status, "active"),
								),
							),
					),
					notExists(
						db
							.select({ id: projects.id })
							.from(projects)
							.where(
								and(
									eq(projects.objectiveId, sql`c.id`),
									eq(projects.orgId, sql`c."orgId"`),
									eq(projects.status, "active"),
								),
							),
					),
				),
			),
		)
		.orderBy(sql`c.key`)
		.limit(scopeLimit);
	const scopePage = db.$with("scope_page").as(
		continuations
			? continued
			: db
					.select({
						key: sql<string>`${scopes.key}`.as("key"),
						id: sql<string>`${scopes.id}`.as("id"),
						orgId: sql<string>`${scopes.orgId}`.as("orgId"),
						kind: sql<"project" | "objective">`${scopes.kind}`.as("kind"),
						name: sql<string>`${scopes.name}`.as("name"),
						policy: sql<string | null>`${scopes.policy}`.as("policy"),
						createdAt: sql<string>`${scopes.createdAt}`.as("createdAt"),
						owner: sql<string | null>`${scopes.owner}`.as("owner"),
						objectiveId: sql<string | null>`${scopes.objectiveId}`.as(
							"objectiveId",
						),
						workAfter: sql<
							string | null
						>`${workAfter === null ? null : String(workAfter)}::text`.as(
							"workAfter",
						),
					})
					.from(scopes)
					.orderBy(asc(scopes.key))
					.limit(scopeLimit),
	);
	const pastWork = (afterId: SQL | typeof scopePage.workAfter) =>
		or(isNull(afterId), gt(work.id, afterId));
	const workEnd = (scopeColumn: typeof work.projectId) =>
		db
			.select({ id: work.id })
			.from(work)
			.where(
				and(
					eq(work.orgId, scopePage.orgId),
					eq(scopeColumn, scopePage.id),
					pastWork(scopePage.workAfter),
				),
			)
			.orderBy(asc(work.id))
			.limit(1)
			.offset(workLimit - 1);
	const page = db.$with("page").as(
		db
			.select({
				key: scopePage.key,
				id: scopePage.id,
				orgId: scopePage.orgId,
				kind: scopePage.kind,
				name: scopePage.name,
				policy: scopePage.policy,
				createdAt: scopePage.createdAt,
				owner: scopePage.owner,
				objectiveId: scopePage.objectiveId,
				workAfter: scopePage.workAfter,
				workEnd: sql<
					string | null
				>`CASE ${scopePage.kind} WHEN 'project' THEN (${workEnd(work.projectId)}) ELSE (${workEnd(work.objectiveId)}) END`.as(
					"workEnd",
				),
			})
			.from(scopePage),
	);
	const scopeWorkSelection = {
		key: page.key,
		workItemId: work.id,
		orgId: work.orgId,
		disposition: work.disposition,
	};
	const scopeWork = db.$with("scope_work").as(
		db
			.select(scopeWorkSelection)
			.from(page)
			.innerJoin(
				work,
				and(
					eq(work.orgId, page.orgId),
					eq(work.projectId, page.id),
					pastWork(page.workAfter),
					or(isNull(page.workEnd), lte(work.id, page.workEnd)),
				),
			)
			.where(eq(page.kind, "project"))
			.unionAll(
				db
					.select(scopeWorkSelection)
					.from(page)
					.innerJoin(
						work,
						and(
							eq(work.orgId, page.orgId),
							eq(work.objectiveId, page.id),
							pastWork(page.workAfter),
							or(isNull(page.workEnd), lte(work.id, page.workEnd)),
						),
					)
					.where(eq(page.kind, "objective")),
			),
	);
	const workCounts = db.$with("work_counts").as(
		db
			.select({
				key: scopeWork.key,
				pendingCount:
					sql<number>`sum(CASE WHEN ${scopeWork.disposition} IN ('proposed','accepted') THEN 1 ELSE 0 END)::integer`.as(
						"pendingCount",
					),
			})
			.from(scopeWork)
			.groupBy(scopeWork.key),
	);
	const attemptActivity = db.$with("attempt_activity").as(
		db
			.select({
				key: scopeWork.key,
				activity:
					sql`max(${continuityPgTime(sql`coalesce(${attempts.finishedAt},${attempts.heartbeatAt},${attempts.startedAt})`)})`.as(
						"activity",
					),
				failedCount:
					sql<number>`sum(CASE WHEN ${attempts.outcome}='failed' AND ${scopeWork.disposition} NOT IN ('completed','cancelled') THEN 1 ELSE 0 END)::integer`.as(
						"failedCount",
					),
			})
			.from(scopeWork)
			.innerJoin(
				attempts,
				and(
					eq(attempts.orgId, scopeWork.orgId),
					eq(attempts.workItemId, scopeWork.workItemId),
				),
			)
			.groupBy(scopeWork.key),
	);
	const activity = db.$with("activity").as(
		db
			.select({ key: attemptActivity.key, activity: attemptActivity.activity })
			.from(attemptActivity)
			.unionAll(
				db
					.select({
						key: scopeWork.key,
						activity:
							sql`max(${continuityPgTime(sql`CASE WHEN ${runs.status} IN ('completed','failed','canceled') THEN coalesce(${runs.completedAt},${runs.startedAt}) ELSE coalesce(${runs.lastReconciledAt},${runs.startedAt}) END`)})`.as(
								"activity",
							),
					})
					.from(scopeWork)
					.innerJoin(
						runs,
						and(
							eq(runs.organizationId, scopeWork.orgId),
							eq(runs.workItemId, scopeWork.workItemId),
						),
					)
					.where(sql`${runs.runtimeEnvironment}=${environment}`)
					.groupBy(scopeWork.key),
			),
	);
	const latestActivity = db.$with("latest_activity").as(
		db
			.select({
				key: activity.key,
				activity: sql`max(${activity.activity})`.as("activity"),
			})
			.from(activity)
			.groupBy(activity.key),
	);
	const owner = stallAlias(db, tedis, "owner"),
		coordinator = stallAlias(db, tedis, "coordinator");
	return db
		.with(
			projectPage,
			objectivePage,
			scopes,
			scopePage,
			page,
			scopeWork,
			workCounts,
			attemptActivity,
			activity,
			latestActivity,
		)
		.select({
			key: page.key,
			id: page.id,
			orgId: page.orgId,
			kind: page.kind,
			name: page.name,
			policy: page.policy,
			createdAt: sql<string>`${continuityPgTimestamp(continuityPgTime(sql`${page.createdAt}`))}`,
			tediId: sql<string | null>`coalesce(${owner.id},${coordinator.id})`,
			slug: sql<string | null>`coalesce(${owner.slug},${coordinator.slug})`,
			hasOwner: sql<number>`(${owner.id} IS NOT NULL)::integer`,
			lastActivityAt: sql<string>`${continuityPgTimestamp(sql`greatest(${continuityPgTime(sql`${page.createdAt}`)},${latestActivity.activity})`)}`,
			pendingCount: sql<number>`coalesce(${workCounts.pendingCount},0)`,
			failedCount: sql<number>`coalesce(${attemptActivity.failedCount},0)`,
			workEnd: page.workEnd,
			objectiveId: page.objectiveId,
		})
		.from(page)
		.leftJoin(
			owner,
			and(
				eq(owner.id, page.owner),
				eq(owner.organizationId, page.orgId),
				eq(owner.status, "active"),
			),
		)
		.leftJoin(
			coordinator,
			and(
				eq(
					coordinator.id,
					sql`${page.policy}::text::jsonb->>'coordinatorTediId'`,
				),
				eq(coordinator.organizationId, page.orgId),
				eq(coordinator.status, "active"),
			),
		)
		.leftJoin(latestActivity, eq(latestActivity.key, page.key))
		.leftJoin(workCounts, eq(workCounts.key, page.key))
		.leftJoin(attemptActivity, eq(attemptActivity.key, page.key))
		.orderBy(asc(page.key));
}
