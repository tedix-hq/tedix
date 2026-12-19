import { and, asc, desc, eq, gte, inArray, ne, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { coreTable } from "../../core-store/client";
import { coreStore, sqliteIndexHint } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import {
	type Project,
	projects as schemaProjects,
} from "../../schema/projects";
import { tedis as schemaTedis } from "../../schema/tedis";
import {
	anyWorkAgentSessionReport,
	workAgentSessions as schemaWorkAgentSessions,
} from "../../schema/work-agent-sessions";
import { workProjectHealthJudgments as schemaWorkProjectHealthJudgments } from "../../schema/work-cases";
import { workAttempts as schemaWorkAttempts } from "../../schema/work-attempts";
import type {
	WorkItemDisposition,
	WorkItemKind,
} from "../../schema/work-item-enums";
import { workItems as schemaWorkItems } from "../../schema/work-items";
import {
	computeWorkItemRollupTotals,
	type WorkItemRollupTotals,
} from "../work-items/hierarchy";

/** Top-tier work items directly grouped under a project. */
export interface ProjectTopLevelItem {
	id: string;
	workKind: WorkItemKind;
	title: string;
	status: WorkItemDisposition;
}

export interface ProjectRollup extends WorkItemRollupTotals {
	projectId: string;
	/** project/epic tier items grouped under this project. */
	topLevelItems: ProjectTopLevelItem[];
	/** True when the item cap stopped the scan before every row was counted. */
	truncated: boolean;
}

/**
 * Hard cap on work items scanned per project rollup. `work_items` is the busiest
 * table, and `getProjectRollup` is the one hierarchy read with no natural depth
 * bound (it flat-scans every row for a `projectId`), so the cap keeps a huge
 * project inside the 10s D1 gateway budget. Mirrors the subtree node cap
 * (WORK_ITEM_SUBTREE_NODE_CAP, queries/work-items.ts).
 */
const PROJECT_ROLLUP_ITEM_CAP = 2000;

/**
 * Rollup across the work items grouped under a project (all statuses), plus the
 * project/epic-tier headline items. Flat, index-backed (`idx_work_items_project`)
 * scan — no BFS. Capped at {@link PROJECT_ROLLUP_ITEM_CAP}: one extra row is read
 * (LIMIT cap+1) purely to detect overflow, and `truncated` is set when the
 * project has more items than the cap so callers know the totals are partial.
 */
export async function getProjectRollup(
	db: DbQueryClient,
	params: { orgId: string; projectId: string },
): Promise<ProjectRollup> {
	const workItems = coreTable(db, schemaWorkItems);
	const rows = await db
		.select({
			id: workItems.id,
			workKind: workItems.workKind,
			title: workItems.title,
			disposition: workItems.disposition,
			parentWorkItemId: workItems.parentWorkItemId,
		})
		.from(workItems)
		.where(
			and(
				eq(workItems.orgId, params.orgId),
				eq(workItems.projectId, params.projectId),
			),
		)
		.orderBy(asc(workItems.createdAt))
		.limit(PROJECT_ROLLUP_ITEM_CAP + 1);

	const truncated = rows.length > PROJECT_ROLLUP_ITEM_CAP;
	const scanned = truncated ? rows.slice(0, PROJECT_ROLLUP_ITEM_CAP) : rows;

	const totals = computeWorkItemRollupTotals(scanned);
	const topLevelItems: ProjectTopLevelItem[] = scanned
		.filter((row) => row.parentWorkItemId === null)
		.map((row) => ({
			id: row.id,
			workKind: row.workKind,
			title: row.title,
			status: row.disposition,
		}));

	return { projectId: params.projectId, ...totals, topLevelItems, truncated };
}

/** One Portfolio card: the project plus its counts, next item, health and activity. */
export interface ProjectPortfolioEntry {
	project: Project;
	leadTediName: string | null;
	total: number;
	byDisposition: Record<string, number>;
	/** Oldest accepted top-level item, else the oldest proposed one. */
	next: { id: string; title: string } | null;
	health:
		| (typeof schemaWorkProjectHealthJudgments.$inferSelect)["status"]
		| null;
	/** Newest heartbeat from recent Attempts (since yesterday UTC), or session report. */
	lastActivityAt: string | null;
}

/**
 * The whole Portfolio in one D1 round trip: projects ordered by key, each with
 * what its card shows. Work aggregates join through `projects`; heartbeat
 * activity reads recent Attempts rather than the organization's entire history.
 */
export async function listProjectPortfolio(
	db: DbQueryClient,
	params: {
		orgId: string;
		limit: number;
		excludeProjectId?: string;
		now?: Date;
	},
): Promise<{ data: ProjectPortfolioEntry[] }> {
	const projects = coreTable(db, schemaProjects);
	const workItems = coreTable(db, schemaWorkItems);
	const workAttempts = coreTable(db, schemaWorkAttempts);
	const workAgentSessions = coreTable(db, schemaWorkAgentSessions);
	const workProjectHealthJudgments = coreTable(
		db,
		schemaWorkProjectHealthJudgments,
	);
	const tedis = coreTable(db, schemaTedis);
	const since = new Date(
		(params.now ?? new Date()).getTime() - 24 * 60 * 60 * 1000,
	)
		.toISOString()
		.slice(0, 10);
	const projectScope = and(
		eq(projects.orgId, params.orgId),
		params.excludeProjectId
			? ne(projects.id, params.excludeProjectId)
			: undefined,
	);
	const orgProject = and(eq(projects.id, workItems.projectId), projectScope);
	// Each project seeks its own next item, health and latest report from an
	// index; grouping over the organization read every open item, judgment and
	// session on every Activity open.
	const postgres = coreStore(db) === "postgres";
	const nextRow = alias(workItems, "next_row");
	const judged = alias(workProjectHealthJudgments, "judged");
	const report = alias(workAgentSessions, "report");
	const next = sql<string | null>`(${db
		.select({
			value: postgres
				? sql`json_build_object('id', ${nextRow.id}, 'title', ${nextRow.title})::text`
				: sql`json_object('id', ${nextRow.id}, 'title', ${nextRow.title})`,
		})
		.from(nextRow)
		.where(
			and(
				eq(nextRow.orgId, projects.orgId),
				eq(nextRow.projectId, projects.id),
				inArray(nextRow.disposition, ["accepted", "proposed"]),
				// Unary plus: with production statistics the planner otherwise seeks
				// every top-level item in the database through idx_work_items_parent.
				sql`${sqliteIndexHint(db, nextRow.parentWorkItemId)} IS NULL`,
			),
		)
		.orderBy(
			desc(sql`${nextRow.disposition} = 'accepted'`),
			asc(nextRow.createdAt),
			asc(nextRow.id),
		)
		.limit(1)})`.as("next_item");
	const health = sql<ProjectPortfolioEntry["health"]>`(${db
		.select({ value: judged.status })
		.from(judged)
		.where(
			and(eq(judged.orgId, projects.orgId), eq(judged.projectId, projects.id)),
		)
		.orderBy(desc(judged.observedAt), desc(judged.id))
		.limit(1)})`.as("health_status");
	// The partial index's own condition, stated so the read is given it.
	const reportAt = sql<string | null>`(${db
		.select({ value: report.lastEventAt })
		.from(report)
		.where(
			and(
				eq(report.organizationId, projects.orgId),
				eq(report.projectId, projects.id),
				postgres ? sql`${report.lastEventAt} >= ''` : anyWorkAgentSessionReport,
			),
		)
		.orderBy(desc(report.lastEventAt))
		.limit(1)})`.as("report_at");

	const [projectRows, countRows, attemptRows] = await db.batch([
		db
			.select({
				project: projects,
				leadTediName: sql<
					string | null
				>`coalesce(nullif(${tedis.displayName}, ''), ${tedis.name})`.as(
					"lead_tedi_name",
				),
				next,
				health,
				reportAt,
			})
			.from(projects)
			.leftJoin(
				tedis,
				and(
					eq(tedis.id, projects.leadTediId),
					eq(tedis.organizationId, projects.orgId),
				),
			)
			.where(projectScope)
			.orderBy(asc(projects.key))
			.limit(params.limit),
		db
			.select({
				projectId: sql<string>`${workItems.projectId}`.as("count_project_id"),
				disposition: workItems.disposition,
				count: sql<number>`count(*)`.as("item_count"),
			})
			.from(workItems)
			.innerJoin(projects, orgProject)
			.where(eq(workItems.orgId, params.orgId))
			.groupBy(workItems.projectId, workItems.disposition),
		db
			.select({
				projectId: sql<string>`${workItems.projectId}`.as("attempt_project_id"),
				at: sql<string | null>`max(${workAttempts.heartbeatAt})`.as(
					"attempt_at",
				),
			})
			.from(workAttempts)
			.innerJoin(
				workItems,
				and(
					eq(workItems.orgId, workAttempts.orgId),
					eq(workItems.id, workAttempts.workItemId),
				),
			)
			.innerJoin(projects, orgProject)
			.where(
				and(
					eq(workAttempts.orgId, params.orgId),
					gte(workAttempts.startedAt, since),
				),
			)
			.groupBy(workItems.projectId),
	]);

	const counts = new Map<string, Record<string, number>>();
	for (const row of countRows) {
		const byDisposition = counts.get(row.projectId) ?? {};
		byDisposition[row.disposition] = Number(row.count);
		counts.set(row.projectId, byDisposition);
	}
	const attemptAt = new Map(attemptRows.map((row) => [row.projectId, row.at]));
	return {
		data: projectRows.map(
			({ project, leadTediName, next, health, reportAt }) => {
				const byDisposition = counts.get(project.id) ?? {};
				const attempt = attemptAt.get(project.id) ?? null;
				return {
					project,
					leadTediName: leadTediName ?? null,
					total: Object.values(byDisposition).reduce((sum, n) => sum + n, 0),
					byDisposition,
					next: next
						? (JSON.parse(next) as { id: string; title: string })
						: null,
					health: health ?? null,
					lastActivityAt:
						attempt && (!reportAt || attempt > reportAt)
							? attempt
							: (reportAt ?? null),
				};
			},
		),
	};
}
