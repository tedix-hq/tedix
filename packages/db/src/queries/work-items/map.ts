import { CREDIT_STOP_MARKER } from "@tedix/api-contract/utils/work-credit-stop";
import { dispatcherHealthReports } from "../../schema-pg/tables/external-agents";
import { tediObjectives, tedis } from "../../schema-pg/tables/tedis";
import {
	projects,
	workAttempts,
	workEvents,
	workItemComments,
	workItemRelations,
	workItems,
	workResourceReservations,
} from "../../schema-pg/tables/work";
import { workInteractions } from "../../schema-pg/tables/work-interactions";
/**
 * One read of the organization's live Work for the Work Map: live items with
 * their latest event, comment and Attempt, the epics above them, child
 * progress, purposes, open requests, relations, active resource claims and
 * supervisor heartbeats. One sequential D1 batch; signals are derived by the
 * caller. `excludeProjectId` withholds one project's rows and reports its
 * work item ids so the caller can detach cross-project parent references.
 */
import {
	and,
	desc,
	eq,
	gt,
	inArray,
	isNotNull,
	isNull,
	ne,
	or,
	sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { withoutJit } from "../../core-store/statement-budget";
import type { DbQueryClient } from "../../query-client";

import { titleWordsFilter } from "./work-item-search";
import { workGroupFilter } from "./work-group-filter";

const WORK_MAP_ITEM_LIMIT = 500;

interface WorkMapReadParams {
	orgId: string;
	now: string;
	excludeProjectId?: string;
	preferProjectId?: string;
	epicId?: string;
	withoutWorkGroup?: boolean;
	titleContains?: string;
	projectId?: string;
}

/** The statements of one Work Map read, in the order the snapshot takes them. */
export function buildWorkMapReads(db: DbQueryClient, p: WorkMapReadParams) {
	const e = alias(workEvents, "e");
	const c = alias(workItemComments, "c");
	const a = alias(workAttempts, "a");
	const latest = alias(workEvents, "latest");
	const child = alias(workItems, "child");
	const outsideExcludedProject = p.excludeProjectId
		? or(
				isNull(workItems.projectId),
				ne(workItems.projectId, p.excludeProjectId),
			)
		: undefined;
	return [
		db
			.select({
				id: workItems.id,
				title: workItems.title,
				disposition: workItems.disposition,
				priority: workItems.priority,
				projectId: workItems.projectId,
				objectiveId: workItems.objectiveId,
				workClass: workItems.workClass,
				parentId: workItems.parentWorkItemId,
				ownerType: workItems.accountableOwnerType,
				ownerId: workItems.accountableOwnerId,
				stewardType: workItems.stewardType,
				stewardId: workItems.stewardId,
				createdAt: workItems.createdAt,
				acceptedAt: workItems.acceptedAt,
				startAt: workItems.startAt,
				executorType: workItems.executorType,
				executor: workItems.executorId,
				tediName: sql<
					string | null
				>`coalesce(nullif(trim(${tedis.displayName}), ''), ${tedis.name})`.as(
					"tedi_name",
				),
				laneState: sql<string | null>`${workItems.dispatchState}`.as(
					"lane_state",
				),
				lastEventAt: latest.occurredAt,
				lastEventType: latest.eventType,
				lastComment: sql<string | null>`(${db
					.select({ body: sql`substr(${c.body}, 1, 400)` })
					.from(c)
					.where(
						and(eq(c.orgId, workItems.orgId), eq(c.workItemId, workItems.id)),
					)
					.orderBy(desc(c.createdAt))
					.limit(1)})`.as("last_comment"),
				attemptStatus: sql<string | null>`(${db
					.select({
						status: sql`case when ${a.executorType} = 'tedi'
						and ${a.runtimeState} = 'failed'
						and strpos(${a.summary}, ${CREDIT_STOP_MARKER}) > 0
						then 'credit_stopped' else ${a.runtimeState} end`,
					})
					.from(a)
					.where(
						and(eq(a.orgId, workItems.orgId), eq(a.workItemId, workItems.id)),
					)
					.orderBy(desc(a.attemptNumber))
					.limit(1)})`.as("attempt_status"),
			})
			.from(workItems)
			.leftJoin(
				tedis,
				and(
					eq(workItems.executorType, "tedi"),
					eq(tedis.organizationId, workItems.orgId),
					eq(tedis.id, workItems.executorId),
				),
			)
			.leftJoin(
				latest,
				eq(
					latest.id,
					db
						.select({ id: e.id })
						.from(e)
						.where(
							and(eq(e.orgId, workItems.orgId), eq(e.workItemId, workItems.id)),
						)
						.orderBy(desc(e.sequence))
						.limit(1),
				),
			)
			.where(
				and(
					eq(workItems.orgId, p.orgId),
					inArray(workItems.disposition, ["proposed", "accepted"]),
					outsideExcludedProject,
					workGroupFilter(db, p),
					titleWordsFilter(p.titleContains),
					p.projectId ? eq(workItems.projectId, p.projectId) : undefined,
				),
			)
			.orderBy(
				...(p.preferProjectId
					? [
							sql`case when ${workItems.projectId} = ${p.preferProjectId} then 0 else 1 end`,
						]
					: []),
				desc(workItems.createdAt),
			)
			.limit(WORK_MAP_ITEM_LIMIT + 1),
		db
			.select({
				id: workItems.id,
				title: workItems.title,
				disposition: workItems.disposition,
				projectId: workItems.projectId,
				objectiveId: workItems.objectiveId,
				parentId: workItems.parentWorkItemId,
				childCounts: sql<string>`(SELECT coalesce(json_object_agg(
					counted.disposition, counted.count), '{}'::json)::text
					FROM (SELECT ${child.disposition}, count(*) AS count
						FROM ${workItems} ${child}
						WHERE ${and(
							eq(child.orgId, p.orgId),
							eq(child.parentWorkItemId, workItems.id),
							p.excludeProjectId
								? or(
										isNull(child.projectId),
										ne(child.projectId, p.excludeProjectId),
									)
								: undefined,
						)}
						GROUP BY ${child.disposition}) AS counted)`
					.mapWith(
						(counts: string) => JSON.parse(counts) as Record<string, number>,
					)
					.as("child_counts"),
			})
			.from(workItems)
			.where(
				and(
					eq(workItems.orgId, p.orgId),
					outsideExcludedProject,
					// Parents of live Work, and their parents. LIMIT keeps each step a
					// lookup by id: as a plain join it read every item of the
					// organization that has a parent, 4 to 15 s when not in memory.
					sql`${workItems.id} IN (WITH RECURSIVE above(id) AS (
						SELECT ${child.parentWorkItemId} FROM ${workItems} ${child}
						WHERE ${child.orgId} = ${p.orgId}
							AND ${child.disposition} IN ('proposed', 'accepted')
							AND ${child.parentWorkItemId} IS NOT NULL
						UNION
						SELECT parent.id FROM above
						CROSS JOIN LATERAL (
							SELECT ${child.parentWorkItemId} AS id
							FROM ${workItems} ${child}
							WHERE ${child.id} = above.id AND ${child.orgId} = ${p.orgId}
							LIMIT 1
						) AS parent
						WHERE parent.id IS NOT NULL
					) SELECT id FROM above)`,
				),
			)
			.limit(WORK_MAP_ITEM_LIMIT),
		db
			.select({
				id: projects.id,
				name: projects.name,
				objectiveId: projects.objectiveId,
				ownerUserId: projects.ownerUserId,
			})
			.from(projects)
			.where(
				and(
					eq(projects.orgId, p.orgId),
					isNull(projects.archivedAt),
					p.excludeProjectId ? ne(projects.id, p.excludeProjectId) : undefined,
				),
			)
			.limit(WORK_MAP_ITEM_LIMIT),
		db
			.select({ id: tediObjectives.id, title: tediObjectives.title })
			.from(tediObjectives)
			.where(eq(tediObjectives.orgId, p.orgId))
			.limit(WORK_MAP_ITEM_LIMIT),
		db
			.select({
				id: workInteractions.id,
				workItemId: sql<string>`${workInteractions.workItemId}`.as(
					"work_item_id",
				),
				subject: workInteractions.subject,
				targetType: workInteractions.targetType,
				targetId: workInteractions.targetId,
				creatorType: workInteractions.creatorType,
				creatorId: workInteractions.creatorId,
				createdAt: workInteractions.createdAt,
			})
			.from(workInteractions)
			.where(
				and(
					eq(workInteractions.orgId, p.orgId),
					eq(workInteractions.status, "open"),
					isNotNull(workInteractions.workItemId),
					or(
						isNull(workInteractions.expiresAt),
						gt(workInteractions.expiresAt, p.now),
					),
				),
			)
			.orderBy(desc(workInteractions.createdAt))
			.limit(WORK_MAP_ITEM_LIMIT),
		db
			.select({
				fromId: workItemRelations.fromWorkItemId,
				toId: workItemRelations.toWorkItemId,
				type: workItemRelations.relationType,
			})
			.from(workItemRelations)
			.where(
				and(
					eq(workItemRelations.orgId, p.orgId),
					inArray(workItemRelations.relationType, ["blocks", "duplicates"]),
				),
			)
			.limit(2000),
		db
			.select({
				workItemId: workResourceReservations.workItemId,
				resourceKey: workResourceReservations.resourceKey,
			})
			.from(workResourceReservations)
			.where(
				and(
					eq(workResourceReservations.orgId, p.orgId),
					eq(workResourceReservations.state, "active"),
					gt(workResourceReservations.expiresAt, p.now),
				),
			)
			.limit(2000),
		// A lane's full report is mostly provider detail the map never shows.
		db
			.select({
				reporterId: dispatcherHealthReports.reporterId,
				executor: dispatcherHealthReports.executor,
				lane: dispatcherHealthReports.lane,
				running: dispatcherHealthReports.running,
				reportedAt: dispatcherHealthReports.reportedAt,
				topReason: dispatcherHealthReports.topReason,
				topReasonCount: dispatcherHealthReports.topReasonCount,
				dutyState: sql<
					string | null
				>`${dispatcherHealthReports.duty} ->> 'state'`.as("duty_state"),
				dutyProblem: sql<
					string | null
				>`${dispatcherHealthReports.duty} ->> 'lastProblem'`.as("duty_problem"),
				runningTasks: sql<
					string | null
				>`${dispatcherHealthReports.duty} #>> '{activity,currentCount}'`.as(
					"running_tasks",
				),
			})
			.from(dispatcherHealthReports)
			.where(eq(dispatcherHealthReports.orgId, p.orgId)),
		db
			.select({ id: workItems.id })
			.from(workItems)
			.where(
				and(
					eq(workItems.orgId, p.orgId),
					p.excludeProjectId
						? eq(workItems.projectId, p.excludeProjectId)
						: sql`false`,
				),
			),
	] as const;
}

export async function readWorkMapSnapshot(
	db: DbQueryClient,
	p: WorkMapReadParams,
) {
	const [
		,
		items,
		epics,
		projectRows,
		objectiveRows,
		interactions,
		relations,
		claims,
		heartbeats,
		excludedIdRows,
	] = await db.batch([withoutJit(db), ...buildWorkMapReads(db, p)]);
	return {
		items: items
			.slice(0, WORK_MAP_ITEM_LIMIT)
			.map(({ attemptStatus, ...row }) => ({
				...row,
				attemptState:
					attemptStatus === "credit_stopped" ? "failed" : attemptStatus,
				creditStopped: attemptStatus === "credit_stopped",
			})),
		truncated: items.length > WORK_MAP_ITEM_LIMIT,
		epics,
		projects: projectRows,
		objectives: objectiveRows,
		interactions,
		relations,
		claims,
		heartbeats,
		excludedIds: excludedIdRows.map((row) => row.id),
	};
}

export type WorkMapSnapshot = Awaited<ReturnType<typeof readWorkMapSnapshot>>;
