import {
	and,
	asc,
	count,
	eq,
	getTableName,
	gte,
	inArray,
	isNull,
	lte,
	ne,
	or,
	sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import type { WorkDashboardScope } from "@tedix/api-contract/schemas/os-work-dashboard";
import { coreTable } from "../../core-store/client";
import { coreStore } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { projects } from "../../schema/projects";
import { workCaseItems, workCases } from "../../schema/work-cases";
import { workAttempts } from "../../schema/work-attempts";
import { workEvents } from "../../schema/work-events";
import { workItemRelations, workItems } from "../../schema/work-items";
import { dependencyBlocks, landedAndUnverified } from "./dependency-readiness";

type Scope = { orgId: string; projectId: string; epicId?: string };

function workWaveRows(
	db: DbQueryClient,
	items: ReturnType<typeof coreTable<typeof workItems>>,
) {
	const attempts = coreTable(db, workAttempts);
	// Drizzle unqualifies outer columns inside single-table SELECT projections.
	const itemTable = sql.identifier(getTableName(items));
	const itemId = sql`${itemTable}.${sql.identifier(items.id.name)}`;
	const itemOrgId = sql`${itemTable}.${sql.identifier(items.orgId.name)}`;
	return db.select({
		id: items.id,
		title: items.title,
		disposition: items.disposition,
		startedAt: sql<string | null>`(
				SELECT min(attempt.started_at) FROM ${attempts} attempt
				WHERE attempt.org_id = ${itemOrgId} AND attempt.work_item_id = ${itemId}
			)`.as("wave_started_at"),
		endedAt: sql<
			string | null
		>`coalesce(${items.completedAt}, ${items.cancelledAt})`.as("wave_ended_at"),
	});
}

export async function listEpicWorkWaves(
	db: DbQueryClient,
	orgId: string,
	caseId: string,
) {
	const items = coreTable(db, workItems);
	const links = coreTable(db, workCaseItems);
	return workWaveRows(db, items)
		.from(links)
		.innerJoin(
			items,
			and(eq(items.orgId, links.orgId), eq(items.id, links.workItemId)),
		)
		.where(and(eq(links.orgId, orgId), eq(links.caseId, caseId)))
		.orderBy(asc(links.discoveredAt), asc(links.id));
}

export async function readWorkProgress(db: DbQueryClient, scope: Scope) {
	const items = coreTable(db, workItems);
	const cases = coreTable(db, workCases);
	const links = coreTable(db, workCaseItems);
	const relations = coreTable(db, workItemRelations);
	const blocker = alias(items, "blocker");
	// Drizzle unqualifies outer columns inside single-table SELECT projections.
	const itemTable = sql.identifier(getTableName(items));
	const itemId = sql`${itemTable}.${sql.identifier(items.id.name)}`;
	const itemOrgId = sql`${itemTable}.${sql.identifier(items.orgId.name)}`;
	const [epic] = scope.epicId
		? await db
				.select({ id: cases.id, title: cases.title })
				.from(cases)
				.where(
					and(
						eq(cases.orgId, scope.orgId),
						eq(cases.projectId, scope.projectId),
						eq(cases.id, scope.epicId),
					),
				)
				.limit(1)
		: [];
	if (scope.epicId && !epic) return null;

	const inScope = and(
		eq(items.orgId, scope.orgId),
		eq(items.projectId, scope.projectId),
		// bound-params: the membership subquery binds only the org and epic IDs
		epic
			? inArray(
					items.id,
					db
						.select({ id: links.workItemId })
						.from(links)
						.where(
							and(eq(links.orgId, scope.orgId), eq(links.caseId, epic.id)),
						),
				)
			: undefined,
	);
	const openScope = and(
		inScope,
		inArray(items.disposition, ["proposed", "accepted"]),
	);
	const blockerInProject = sql`${blocker.projectId} = ${scope.projectId}`;
	const [totals, openItems, waves, blockers] = await db.batch([
		db
			.select({
				disposition: items.disposition,
				count: count().as("item_count"),
			})
			.from(items)
			.where(inScope)
			.groupBy(items.disposition),
		db
			.select({
				id: items.id,
				title: items.title,
				landedUnverified: sql<
					boolean | number
				>`${landedAndUnverified(db, itemOrgId, itemId)}`.as(
					"landed_unverified",
				),
			})
			.from(items)
			.where(openScope),
		workWaveRows(db, items)
			.from(items)
			.where(
				and(
					inScope,
					epic ? sql`lower(${items.title}) like 'wave %'` : sql`false`,
				),
			),
		db
			.select({
				blockedId: sql<string>`${items.id}`.as("blocked_id"),
				blockerId: sql<
					string | null
				>`case when ${blockerInProject} then ${blocker.id} end`.as(
					"blocker_id",
				),
				blockerTitle: sql<
					string | null
				>`case when ${blockerInProject} then ${blocker.title} end`.as(
					"blocker_title",
				),
			})
			.from(items)
			.innerJoin(
				relations,
				and(
					eq(relations.orgId, items.orgId),
					eq(relations.toWorkItemId, items.id),
				),
			)
			.innerJoin(
				blocker,
				and(
					eq(blocker.orgId, relations.orgId),
					eq(blocker.id, relations.fromWorkItemId),
				),
			)
			.where(
				and(
					openScope,
					eq(relations.relationType, "blocks"),
					dependencyBlocks(
						db,
						{
							orgId: relations.orgId,
							fromId: relations.fromWorkItemId,
							toId: relations.toWorkItemId,
							metadata: relations.metadata,
						},
						blocker,
					),
				),
			),
	]);
	return { epic, totals, openItems, waves, blockers };
}

const WEEK_MS = 7 * 86_400_000;

export async function readWorkLeadTime(
	db: DbQueryClient,
	orgId: string,
	scope: WorkDashboardScope,
	now: Date,
	excludeProjectId?: string,
) {
	const items = coreTable(db, workItems);
	const links = coreTable(db, workCaseItems);
	const areas = coreTable(db, projects);
	const events = coreTable(db, workEvents);
	const through = now.toISOString();
	const cutoff = new Date(now.getTime() - 2 * WEEK_MS).toISOString();
	const split = new Date(now.getTime() - WEEK_MS).toISOString();
	const recentCompletions = db.$with("recent_work_completions").as(
		db
			.selectDistinct({ workItemId: events.workItemId })
			.from(events)
			.where(
				and(
					eq(events.orgId, orgId),
					eq(events.eventType, "work.completed"),
					gte(events.occurredAt, cutoff),
					lte(events.occurredAt, through),
				),
			),
	);
	const projectFilter =
		"projectId" in scope ? eq(items.projectId, scope.projectId) : undefined;
	const epicFilter =
		// bound-params: SQL subquery binds only the organization and work group IDs.
		scope.kind === "epic"
			? inArray(
					items.id,
					db
						.select({ id: links.workItemId })
						.from(links)
						.where(and(eq(links.orgId, orgId), eq(links.caseId, scope.epicId))),
				)
			: undefined;
	const goalFilter =
		scope.kind === "goal"
			? or(
					eq(items.objectiveId, scope.objectiveId),
					// bound-params: SQL subquery binds only the organization and goal IDs.
					inArray(
						items.projectId,
						db
							.select({ id: areas.id })
							.from(areas)
							.where(
								and(
									eq(areas.orgId, orgId),
									eq(areas.objectiveId, scope.objectiveId),
								),
							),
					),
				)
			: undefined;
	const duration =
		coreStore(db) === "postgres"
			? sql`extract(epoch from (${items.completedAt}::timestamptz - ${items.acceptedAt}::timestamptz)) * 1000`
			: sql`round((julianday(${items.completedAt}) - julianday(${items.acceptedAt})) * 86400000)`;
	const cohort = db.$with("lead_time_cohort").as(
		db
			.select({
				week: sql<number>`case when ${items.completedAt} >= ${split} then 0 else 1 end`.as(
					"completion_week",
				),
				duration: sql<number>`${duration}`.as("lead_time_ms"),
			})
			.from(recentCompletions)
			// Start with indexed completion events so D1 only probes recent items.
			.crossJoin(items)
			.where(
				and(
					eq(items.orgId, orgId),
					eq(items.id, recentCompletions.workItemId),
					eq(items.disposition, "completed"),
					gte(items.completedAt, cutoff),
					lte(items.completedAt, through),
					excludeProjectId
						? or(isNull(items.projectId), ne(items.projectId, excludeProjectId))
						: undefined,
					projectFilter,
					epicFilter,
					goalFilter,
				),
			),
	);
	const ranked = db.$with("ranked_lead_times").as(
		db
			.select({
				week: cohort.week,
				duration: cohort.duration,
				position:
					sql<number>`row_number() over (partition by ${cohort.week} order by ${cohort.duration})`.as(
						"duration_position",
					),
				cohortSize: sql<number>`count(*) over (partition by ${cohort.week})`.as(
					"cohort_size",
				),
			})
			.from(cohort)
			.where(gte(cohort.duration, 0)),
	);
	// Average the middle two durations for an even cohort, or take the middle one.
	const rows = await db
		.with(recentCompletions, cohort, ranked)
		.select({
			week: ranked.week,
			median: sql<number>`avg(${ranked.duration})`
				.mapWith(Number)
				.as("median_lead_time_ms"),
		})
		.from(ranked)
		.where(
			sql`${ranked.position} between ${ranked.cohortSize} / 2.0 and ${ranked.cohortSize} / 2.0 + 1`,
		)
		.groupBy(ranked.week);
	return {
		thisWeekMs: rows.find((row) => row.week === 0)?.median ?? null,
		lastWeekMs: rows.find((row) => row.week === 1)?.median ?? null,
	};
}
