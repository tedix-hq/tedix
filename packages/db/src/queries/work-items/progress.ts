import { and, asc, count, eq, getTableName, inArray, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import { workCaseItems, workCases } from "../../schema/work-factory";
import {
	workAttempts,
	workItemRelations,
	workItems,
} from "../../schema/work-items";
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
