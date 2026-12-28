import { withoutJit } from "../../core-store/statement-budget";
import { alias } from "drizzle-orm/pg-core";
import { osGadgetExecutions } from "../../schema-pg/tables/os-apps";
import { workAgentSessions } from "../../schema-pg/tables/work";
import { osWorkspaceProjects } from "../../schema-pg/tables/workspaces";
import {
	and,
	desc,
	eq,
	gte,
	isNull,
	isNotNull,
	lt,
	type SQL,
	sql,
} from "drizzle-orm";
import { type AnyPgColumn, type PgTable } from "drizzle-orm/pg-core";
import type { DbQueryClient } from "../../query-client";
import { anyOsGadgetExecution } from "../../schema/os-gadget-executions";
import { anyWorkAgentSessionReport } from "../../schema/work-agent-sessions";
import { readContinuityScopeSlicePostgres } from "./continuity-slice-postgres";
import {
	continuityPgTime,
	continuityPgTimestamp,
} from "./continuity-time-postgres";
import {
	CONTINUITY_SCOPE_BATCH_SIZE,
	CONTINUITY_SCOPES_PER_STATEMENT,
	CONTINUITY_WORK_ITEMS_PER_STATEMENT,
	type ContinuityScope,
	type ContinuityScopeSlice,
	type ContinuitySliceParams,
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
		historyScopeKeys,
	}: ContinuitySliceParams,
): Promise<ContinuityScopeSlice[]> {
	return readContinuityScopeSlicePostgres(db, {
		after,
		orgId,
		environment,
		scopeLimit,
		only,
		workAfter,
		workLimit,
		recoveryOnly,
		historyScopeKeys,
	});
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
	Table extends Record<Column, AnyPgColumn> & PgTable,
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
	const rows = alias(table, name) as unknown as Table;
	const top = alias(table, `${name}_top`) as unknown as Table;
	const lastDay = db
		.select({ day: sql`substr(${top[column]}, 1, 10)`.as("day") })
		.from(top as PgTable)
		.where(and(scope(top), isNotNull(top[column])))
		.orderBy(desc(top[column]))
		.limit(1);
	// Aggregating the whole last day can still read hundreds of thousands of
	// rows. Each format sorts chronologically, so seek its last row instead.
	// Postgres locale collations can ignore punctuation, so bound each hour
	// range with digits instead of relying on '!' sorting after a space.
	const latest = (start: string, end: string) =>
		db
			.select({ value: rows[column] })
			.from(rows as PgTable)
			.where(
				and(
					scope(rows),
					undefined,
					gte(rows[column], sql`(${lastDay}) || ${start}`),
					lt(rows[column], sql`(${lastDay}) || ${end}`),
				),
			)
			.orderBy(desc(rows[column]))
			.limit(1);
	return sql`(SELECT max(${continuityPgTime(sql`value`)}) FROM (
  SELECT (${latest("T00:", "T24:")}) AS value UNION ALL SELECT (${latest(" 00:", " 24:")}) AS value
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
	scopes: Pick<ContinuityScope, "key" | "orgId" | "kind" | "id">[],
	environment: string,
	seenWorkspaces: ContinuityHistorySeen,
) {
	const page = JSON.stringify(
		scopes.map((scope) => [scope.key, scope.orgId, scope.kind, scope.id]),
	);
	const scopePage = () => sql`jsonb_array_elements(${page}::text::jsonb) AS s`;
	const key = sql<string>`${sql`s.value ->> 0`}`;
	const orgId = sql<string>`${sql`s.value ->> 1`}`;
	const isProject = sql`${sql`s.value ->> 2`} = 'project'`;
	const id = sql<string>`${sql`s.value ->> 3`}`;
	const unseen = (owners: ContinuityHistorySeen, org: SQL, owner: SQL) =>
		sql`NOT EXISTS (SELECT 1 FROM jsonb_array_elements(${`[${[...owners.keys()].join(",")}]`}::text::jsonb) AS v WHERE v.value ->> 0 = ${org} AND v.value ->> 1 = ${owner})`;
	const none = () => sql<string | null>`NULL`;
	const timestamp = (julian: SQL) => continuityPgTimestamp(julian);

	const p = alias(osWorkspaceProjects, "p");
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

function continuityHistoryByScope(
	historyRows: ContinuityHistoryRow[],
	workspaceActivity: ContinuityHistorySeen,
) {
	const history = new Map<string, Array<string | null>>();
	const note = (key: string, activity: string | null) =>
		history.set(key, [...(history.get(key) ?? []), activity]);
	const links: Array<{ key: string; owner: string }> = [];
	for (const row of historyRows) {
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
	return history;
}

/** One bounded page and one external-history read for the scopes with receipts. */
export async function listAttentionContinuityScopes(
	db: DbQueryClient,
	after: string,
	orgId: string,
	environment: string,
	historyScopeKeys: readonly string[],
): Promise<ContinuityScope[]> {
	const scopes = readContinuityScopeSlicePostgres(db, {
		after,
		orgId,
		environment,
		scopeLimit: CONTINUITY_SCOPE_BATCH_SIZE,
		workAfter: null,
		workLimit: null,
		historyScopeKeys,
	});
	const workspaceActivity: ContinuityHistorySeen = new Map();
	const projects = historyScopeKeys
		.filter((key) => key.startsWith("project:") && key > after)
		.map((key) => ({ key, orgId, kind: "project" as const, id: key.slice(8) }));
	// The receipt-scoped read includes aggregates across all matching Work.
	// Disable JIT compilation for this request's bounded scope page.
	const base = [withoutJit(db), scopes] as const;
	const [, page, rows = []] = await (projects.length
		? db.batch([
				...base,
				readContinuityHistory(db, projects, environment, workspaceActivity),
			])
		: db.batch(base));
	const history = continuityHistoryByScope(rows, workspaceActivity);
	return page.map(
		({ workEnd: _workEnd, objectiveId: _objectiveId, ...scope }) => ({
			...scope,
			lastActivityAt: (history.get(scope.key) ?? []).reduce(
				(latest, activity) => laterActivity(latest, activity),
				scope.lastActivityAt as string | null,
			)!,
		}),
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
	historyScopeKeys?: readonly string[],
): Promise<ContinuityScope[]> {
	const scopes: ContinuityScope[] = [];
	const workspaceActivity: ContinuityHistorySeen = new Map();
	const historyKeys = historyScopeKeys && new Set(historyScopeKeys);
	const scopesPerStatement = historyKeys
		? CONTINUITY_SCOPE_BATCH_SIZE
		: CONTINUITY_SCOPES_PER_STATEMENT;
	let cursor = after;
	while (scopes.length < CONTINUITY_SCOPE_BATCH_SIZE) {
		const scopeLimit = Math.min(
			scopesPerStatement,
			CONTINUITY_SCOPE_BATCH_SIZE - scopes.length,
		);
		const historyLimit = historyKeys
			? Math.max(1, Math.min(historyKeys.size, scopeLimit))
			: CONTINUITY_SCOPES_PER_STATEMENT;
		const slices = await readContinuityScopeSlice(db, {
			after: cursor,
			orgId,
			environment,
			scopeLimit,
			workAfter: null,
			workLimit: Math.floor(CONTINUITY_WORK_ITEMS_PER_STATEMENT / historyLimit),
			historyScopeKeys,
		});
		if (slices.length === 0) break;

		const historyScopes = historyKeys
			? slices.filter((scope) => historyKeys.has(scope.key))
			: slices;
		const historyRows = historyScopes.length
			? await readContinuityHistory(
					db,
					historyScopes,
					environment,
					workspaceActivity,
				)
			: [];
		const history = continuityHistoryByScope(historyRows, workspaceActivity);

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
				scope.parkedCount += next.parkedCount;
				scope.failedCount += next.failedCount;
				scope.lastActivityAt = laterActivity(
					scope.lastActivityAt,
					next.lastActivityAt,
				)!;
				scope.workEnd = next.workEnd;
			}
			pending = more.filter((scope) => scope.workEnd !== null);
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
				scope.parkedCount += more.parkedCount;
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
