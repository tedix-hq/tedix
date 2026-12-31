import { jsonRead } from "../../core-store/pg-sql";
import {
	workAttempts,
	workItemRelations,
	workItems,
} from "../../schema-pg/tables/work";
import { workExecutorReference } from "@tedix/api-contract/schemas/work-execution";
import { INTERNAL_WORK_PURPOSE_CONTEXTS } from "@tedix/api-contract/schemas/work-purpose-context";
import {
	and,
	asc,
	desc,
	eq,
	gt,
	gte,
	inArray,
	isNotNull,
	isNull,
	lte,
	notExists,
	notInArray,
	or,
	sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { DbQueryClient } from "../../query-client";
import { checkExceedsLaneAncestryDepth } from "./admission-statements";
import {
	laneDispatchHasNoSettledResult,
	laneRetryBackoff,
	workAttemptLimitAvailable,
} from "./attempt-limit";
import { workUndatedDeferralWait } from "./deferral";
import {
	dependencyBlocks,
	landedResultHolds,
	workWaitsForChildren,
} from "./dependency-readiness";
import { workHasUnresolvedHumanInteraction } from "./human-wait";
import { workRunBlockWait } from "./run-block-waits";
import type { ListWorkItemsPageOptions } from "./work-item-list-filters";
import {
	titleWordsFilter,
	workItemIdFilter,
	workTextFilter,
	workTitleRank,
} from "./work-item-search";

export function buildWorkItemDispatchClauses(
	db: DbQueryClient,
	options: Pick<
		ListWorkItemsPageOptions,
		"executor" | "executorType" | "dispatchReadyOnly" | "now"
	>,
) {
	const items = workItems;
	const executors = Array.isArray(options.executor)
		? options.executor
		: options.executor
			? [options.executor]
			: undefined;
	if (executors && (executors.length < 1 || executors.length > 10))
		throw new Error("Executor filter requires between 1 and 10 values");

	// Accepted, unassigned Work is offered to the default local lane.
	const defaultLane =
		options.dispatchReadyOnly === true &&
		!options.executorType &&
		executors?.includes("any-local") === true;
	const executorLess = defaultLane
		? and(
				eq(items.disposition, "accepted"),
				isNull(items.executorType),
				isNull(items.executorId),
				isNull(items.dispatchState),
				sql`${jsonRead(items.metadata, ["stewardStarts"])} IS NULL`,
			)
		: undefined;
	// One clause per executor, each on type and id, so a type filter keeps
	// the shape the dispatch index already serves.
	const executorFilter = executors
		? or(
				executorLess,
				...executors.map((executor) => {
					if (options.executorType)
						return and(
							eq(items.executorType, options.executorType),
							eq(items.executorId, executor),
						);
					const reference = workExecutorReference(executor);
					if (executor === "human" || executor === "tedi")
						return eq(items.executorType, reference.type);
					return and(
						eq(items.executorType, reference.type),
						eq(items.executorId, reference.id),
					);
				}),
			)
		: options.executorType
			? eq(items.executorType, options.executorType)
			: undefined;

	if (!options.dispatchReadyOnly)
		return { defaultLane, clauses: [executorFilter] };

	const relation = alias(workItemRelations, "relation");
	const blocker = alias(items, "blocker");
	const liveAttempt = alias(workAttempts, "live_attempt");
	const dispatchNow = options.now ?? new Date().toISOString();
	const readyState = sql`${items.dispatchState} = 'ready'`;

	return {
		defaultLane,
		clauses: [
			executorFilter,
			defaultLane ? or(readyState, executorLess) : readyState,
			and(
				isNull(items.handedInAt),
				workAttemptLimitAvailable(db),
				sql`${laneRetryBackoff(db, dispatchNow)} IS NULL`,
				laneDispatchHasNoSettledResult(db),
				sql`NOT ${landedResultHolds(db, items.orgId, items.id)}`,
				sql`NOT ${workWaitsForChildren(db, items)}`,
				sql`NOT ${checkExceedsLaneAncestryDepth(items)}`,
			),
			and(
				sql`${workRunBlockWait(db, dispatchNow)} IS NULL`,
				sql`${workUndatedDeferralWait(db)} IS NULL`,
			),
			notExists(
				db
					.select({ one: sql`1` })
					.from(relation)
					.innerJoin(
						blocker,
						and(
							eq(blocker.orgId, relation.orgId),
							eq(blocker.id, relation.fromWorkItemId),
						),
					)
					.where(
						and(
							eq(relation.orgId, items.orgId),
							eq(relation.toWorkItemId, items.id),
							eq(relation.relationType, "blocks").inlineParams(),
							dependencyBlocks(
								db,
								{
									orgId: relation.orgId,
									fromId: relation.fromWorkItemId,
									toId: relation.toWorkItemId,
									metadata: relation.metadata,
								},
								blocker,
							),
						),
					),
			),
			// An unexpired Attempt owns the Work; admission answers already_running.
			notExists(
				db
					.select({ one: sql`1` })
					.from(liveAttempt)
					.where(
						and(
							eq(liveAttempt.orgId, items.orgId),
							eq(liveAttempt.workItemId, items.id),
							inArray(liveAttempt.runtimeState, [
								"queued",
								"running",
								"waiting",
								"retrying",
							]).inlineParams(),
							gt(liveAttempt.expiresAt, dispatchNow),
						),
					),
			),
			sql`NOT ${workHasUnresolvedHumanInteraction(db, dispatchNow)}`,
			// Work whose start date is still ahead is not offered to a runner.
			or(isNull(items.startAt), lte(items.startAt, dispatchNow)),
		],
	};
}

export function buildWorkItemBoardClauses(
	db: DbQueryClient,
	options: ListWorkItemsPageOptions,
) {
	const items = workItems;
	const due = sql`coalesce(${items.dueDate}, ${items.deadline})`;
	const dueDay = sql`left(${items.dueDate}, 10)`;
	return [
		options.workKind ? eq(items.workKind, options.workKind) : undefined,
		options.objectiveId
			? eq(items.objectiveId, options.objectiveId)
			: undefined,
		options.workClass ? eq(items.workClass, options.workClass) : undefined,
		options.accountableOwnerId
			? eq(items.accountableOwnerId, options.accountableOwnerId)
			: undefined,
		options.objectiveLinked === undefined
			? undefined
			: options.objectiveLinked
				? isNotNull(items.objectiveId)
				: isNull(items.objectiveId),
		workItemIdFilter(options.idPrefix),
		titleWordsFilter(options.titleContains),
		workTextFilter(options.searchText),
		options.priority ? eq(items.priority, options.priority) : undefined,
		options.customerVisiblePreFilter
			? and(
					sql`${jsonRead(items.metadata, ["agentSession"])} IS NULL`,
					or(
						sql`${jsonRead(items.metadata, ["purposeContext"])} IS NULL`,
						notInArray(sql`${jsonRead(items.metadata, ["purposeContext"])}`, [
							...INTERNAL_WORK_PURPOSE_CONTEXTS,
						]),
					),
				)
			: undefined,
		options.mattersThrough
			? or(
					inArray(items.priority, ["urgent", "high"]),
					and(
						isNotNull(items.deadline),
						lte(items.deadline, options.mattersThrough),
					),
					and(
						isNotNull(items.dueDate),
						lte(items.dueDate, options.mattersThrough),
					),
				)
			: undefined,
		options.overdueBefore
			? sql`CASE
					WHEN ${due} ~ '^\\d{4}-\\d{2}-\\d{2}$' AND pg_input_is_valid(${due}, 'date')
						THEN ${due} < ${options.overdueBefore.day}
					WHEN ${due} ~ '^\\d{4}-\\d{2}-\\d{2}T.*(Z|[+-]\\d{2}:\\d{2})$'
						AND pg_input_is_valid(${due}, 'timestamptz')
						THEN ${due}::timestamptz < ${options.overdueBefore.instant}::timestamptz
					ELSE false
				END`
			: undefined,
		options.dueDays
			? and(
					sql`${dueDay} between ${options.dueDays.from} and ${options.dueDays.through}`,
					sql`CASE
						WHEN ${items.dueDate} ~ '^\\d{4}-\\d{2}-\\d{2}$'
							THEN pg_input_is_valid(${items.dueDate}, 'date')
						WHEN ${items.dueDate} ~ '^\\d{4}-\\d{2}-\\d{2}T.*(Z|[+-]\\d{2}:\\d{2})$'
							THEN pg_input_is_valid(${items.dueDate}, 'timestamptz')
						ELSE false
					END`,
				)
			: undefined,
		options.needsProject
			? and(
					isNull(items.projectId),
					sql`${jsonRead(items.metadata, ["needsProject"], "boolean")} = ${sql`true`}`,
				)
			: undefined,
		options.awaitingApprovalBy
			? and(
					eq(items.disposition, "accepted"),
					isNotNull(items.handedInAt),
					or(
						and(
							eq(items.reviewPolicy, "approval"),
							eq(items.reviewerType, "user"),
							eq(items.reviewerId, options.awaitingApprovalBy),
						),
						and(
							eq(items.reviewPolicy, "none"),
							or(
								eq(items.executorType, "human"),
								sql`${jsonRead(items.metadata, ["chatTaskResultOutputId"])} IS NOT NULL`,
							),
							isNull(items.handedInAttemptId),
							sql`${jsonRead(items.metadata, ["humanHandInRecipients"], "json")} ? ${options.awaitingApprovalBy}`,
						),
					),
				)
			: undefined,
		// A never-updated row's last change is its creation.
		options.changedSince
			? gte(
					sql`COALESCE(${items.updatedAt}, ${items.createdAt})`,
					options.changedSince,
				)
			: undefined,
		options.changedUntil
			? lte(
					sql`COALESCE(${items.updatedAt}, ${items.createdAt})`,
					options.changedUntil,
				)
			: undefined,
		options.openOrFinishedSince
			? or(
					inArray(items.disposition, ["proposed", "accepted"]),
					and(
						eq(items.disposition, "completed"),
						gte(
							sql`COALESCE(${items.completedAt}, ${items.landedAt})`,
							options.openOrFinishedSince,
						),
					),
				)
			: undefined,
	];
}

export function buildWorkItemListOrder(
	db: DbQueryClient,
	options: Pick<
		ListWorkItemsPageOptions,
		"dispatchReadyOnly" | "sortBy" | "searchText"
	>,
) {
	const items = workItems;
	const priorityOrder = sql`CASE ${items.priority} WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END`;

	if (options.dispatchReadyOnly)
		return [
			priorityOrder,
			sql`coalesce(${jsonRead(items.metadata, ["source"])}, '') NOT IN ('tedi.start_agent_run', 'os.workspace.start_run')`,
			sql`${items.dueDate} IS NULL`,
			asc(items.dueDate),
			asc(items.createdAt),
			asc(items.id),
		];
	if (options.sortBy === "completion")
		return [
			sql`COALESCE(${items.completedAt}, ${items.landedAt}, ${items.updatedAt}, ${items.createdAt}) DESC`,
			desc(items.id),
		];
	if (options.sortBy === "changed")
		return [
			sql`COALESCE(${items.updatedAt}, ${items.createdAt}) DESC`,
			desc(items.id),
		];
	return [
		...workTitleRank(options.searchText),
		priorityOrder,
		desc(items.createdAt),
		desc(items.id),
	];
}
