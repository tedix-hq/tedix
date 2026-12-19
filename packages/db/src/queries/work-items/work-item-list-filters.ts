import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import { type WorkExecutorReference } from "@tedix/api-contract/schemas/work-attempts";
import { workExecutorReference } from "@tedix/api-contract/schemas/work-execution";
import { INTERNAL_WORK_PURPOSE_CONTEXTS } from "@tedix/api-contract/schemas/work-purpose-context";
import {
	and,
	eq,
	exists,
	gt,
	gte,
	inArray,
	isNotNull,
	isNull,
	lte,
	ne,
	notExists,
	notInArray,
	or,
	sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import {
	anyIds,
	coreStore,
	jsonRead,
	sqliteIndexHint,
} from "../../core-store/dialect";
import { projects } from "../../schema/projects";
import { workAttempts } from "../../schema/work-attempts";
import type {
	WorkItemClass,
	WorkItemKind,
	WorkItemPriority,
} from "../../schema/work-item-enums";
import {
	type WorkItem,
	workItemRelations,
	workItems,
} from "../../schema/work-items";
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
import { workGroupFilter } from "./work-group-filter";
import {
	titleSubstringFilter,
	workItemIdFilter,
	workTextFilter,
} from "./work-item-search";

export interface ListWorkItemsPageOptions {
	orgId: string;
	executor?: string | string[];
	executorType?: WorkExecutorReference["type"];
	dispatchReadyOnly?: boolean;
	/** The instant `dispatchReadyOnly` compares start dates with; defaults to now. */
	now?: string;
	projectId?: string | null;
	/** Leave out one project's rows before counting and paging. */
	excludeProjectId?: string;
	epicId?: string;
	workItemIds?: readonly string[];
	parentWorkItemId?: string | null;
	disposition?: WorkItem["disposition"];
	/** Leave out rows with this disposition, e.g. proposals still in triage. */
	excludeDisposition?: WorkItem["disposition"];
	openOnly?: boolean;
	withoutWorkGroup?: boolean;
	goalId?: string;
	workKind?: WorkItemKind;
	objectiveId?: string;
	workClass?: WorkItemClass;
	/** Exact accountable owner identity, of any owner type. */
	accountableOwnerId?: string;
	/** true: only rows with an objective; false: only rows without one. */
	objectiveLinked?: boolean;
	/** Lowercase id fragment (6-36 chars of `[0-9a-f-]`), matched in SQL. */
	idPrefix?: string;
	/** Case-insensitive title substring; LIKE wildcards stay literal. */
	titleContains?: string;
	searchText?: string;
	/** Exactly this priority. */
	priority?: WorkItemPriority;
	/**
	 * Exclude records with metadata.agentSession or a metadata.purposeContext
	 * in `INTERNAL_WORK_PURPOSE_CONTEXTS` before pagination. This coarse prefilter
	 * is not authorization or a complete customer-visibility decision.
	 */
	customerVisiblePreFilter?: boolean;
	/** Critical or high priority, or own due date or deadline no later than this instant. */
	mattersThrough?: string;
	/** Only work marked as unfiled that still has no project. */
	needsProject?: boolean;
	/** Accepted Work handed in for this user's approval. */
	awaitingApprovalBy?: string;
	/** Keep rows whose last change (updated_at, else created_at) is at or after this instant. */
	changedSince?: string;
	/** Keep rows whose last change (updated_at, else created_at) is at or before this instant. */
	changedUntil?: string;
	openOrFinishedSince?: string;
	sortBy?: "completion";
	limit?: number;
	offset?: number;
}

export function buildWorkItemListFilters(
	db: DbQueryClient,
	options: ListWorkItemsPageOptions,
) {
	const storeWorkItems = coreTable(db, workItems);
	const storeProjects = coreTable(db, projects);
	const relation = alias(coreTable(db, workItemRelations), "relation");
	const blocker = alias(storeWorkItems, "blocker");
	const liveAttempt = alias(coreTable(db, workAttempts), "live_attempt");
	const dispatchNow = options.now ?? new Date().toISOString();
	const titleContains = options.titleContains?.toLowerCase();
	const executors = Array.isArray(options.executor)
		? options.executor
		: options.executor
			? [options.executor]
			: undefined;
	if (executors && (executors.length < 1 || executors.length > 10))
		throw new Error("Executor filter requires between 1 and 10 values");
	// Accepted Work no one assigned is the default lane's: an any-local filter
	// lists it, so older backlog and every kind reaches a lane without a rewrite.
	const defaultLane =
		options.dispatchReadyOnly === true &&
		!options.executorType &&
		executors?.includes("any-local") === true;
	const executorLess = and(
		eq(storeWorkItems.disposition, "accepted"),
		isNull(storeWorkItems.executorType),
		isNull(storeWorkItems.executorId),
		isNull(storeWorkItems.dispatchState),
	);
	const filters = [
		options.workItemIds
			? anyIds(db, storeWorkItems.id, options.workItemIds)
			: undefined,
		workGroupFilter(db, options),
		options.projectId === undefined
			? undefined
			: options.projectId === null
				? isNull(storeWorkItems.projectId)
				: options.workItemIds
					? sql`${sqliteIndexHint(db, storeWorkItems.projectId)} = ${options.projectId}`
					: eq(storeWorkItems.projectId, options.projectId),
		options.excludeProjectId
			? or(
					isNull(storeWorkItems.projectId),
					ne(storeWorkItems.projectId, options.excludeProjectId),
				)
			: undefined,
		options.parentWorkItemId === undefined
			? undefined
			: options.parentWorkItemId === null
				? isNull(storeWorkItems.parentWorkItemId)
				: eq(storeWorkItems.parentWorkItemId, options.parentWorkItemId),
		options.disposition
			? eq(storeWorkItems.disposition, options.disposition)
			: undefined,
		options.excludeDisposition
			? ne(storeWorkItems.disposition, options.excludeDisposition)
			: undefined,
		options.openOnly
			? inArray(storeWorkItems.disposition, ["proposed", "accepted"])
			: undefined,
		options.goalId
			? or(
					eq(storeWorkItems.objectiveId, options.goalId),
					exists(
						db
							.select({ one: sql`1` })
							.from(storeProjects)
							.where(
								and(
									eq(storeProjects.orgId, storeWorkItems.orgId),
									eq(storeProjects.id, storeWorkItems.projectId),
									eq(storeProjects.objectiveId, options.goalId),
								),
							),
					),
				)
			: undefined,
		// One clause per executor, each on type and id, so a type filter keeps
		// the shape the dispatch index already serves.
		executors
			? or(
					defaultLane ? executorLess : undefined,
					...executors.map((executor) => {
						if (options.executorType)
							return and(
								eq(storeWorkItems.executorType, options.executorType),
								eq(storeWorkItems.executorId, executor),
							);
						const reference = workExecutorReference(executor);
						if (executor === "human" || executor === "tedi")
							return eq(storeWorkItems.executorType, reference.type);
						return and(
							eq(storeWorkItems.executorType, reference.type),
							eq(storeWorkItems.executorId, reference.id),
						);
					}),
				)
			: options.executorType
				? eq(storeWorkItems.executorType, options.executorType)
				: undefined,
		options.dispatchReadyOnly
			? defaultLane
				? or(sql`${storeWorkItems.dispatchState} = 'ready'`, executorLess)
				: sql`${storeWorkItems.dispatchState} = 'ready'`
			: undefined,
		options.dispatchReadyOnly
			? and(
					isNull(storeWorkItems.handedInAt),
					workAttemptLimitAvailable(db),
					sql`${laneRetryBackoff(db, dispatchNow)} IS NULL`,
					laneDispatchHasNoSettledResult(db),
					sql`NOT ${landedResultHolds(db, storeWorkItems.orgId, storeWorkItems.id)}`,
					sql`NOT ${workWaitsForChildren(db, storeWorkItems)}`,
				)
			: undefined,
		options.dispatchReadyOnly
			? and(
					sql`${workRunBlockWait(db, dispatchNow)} IS NULL`,
					sql`${workUndatedDeferralWait(db)} IS NULL`,
				)
			: undefined,
		options.dispatchReadyOnly
			? notExists(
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
								eq(relation.orgId, storeWorkItems.orgId),
								eq(relation.toWorkItemId, storeWorkItems.id),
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
				)
			: undefined,
		// An unexpired Attempt owns the Work; admission answers already_running.
		options.dispatchReadyOnly
			? notExists(
					db
						.select({ one: sql`1` })
						.from(liveAttempt)
						.where(
							and(
								eq(liveAttempt.orgId, storeWorkItems.orgId),
								eq(liveAttempt.workItemId, storeWorkItems.id),
								inArray(liveAttempt.runtimeState, [
									"queued",
									"running",
									"waiting",
									"retrying",
								]).inlineParams(),
								gt(liveAttempt.expiresAt, dispatchNow),
							),
						),
				)
			: undefined,
		options.dispatchReadyOnly
			? sql`NOT ${workHasUnresolvedHumanInteraction(db, dispatchNow)}`
			: undefined,
		// Work whose start date is still ahead is not offered to a runner.
		options.dispatchReadyOnly
			? or(
					isNull(storeWorkItems.startAt),
					lte(storeWorkItems.startAt, dispatchNow),
				)
			: undefined,
		options.workKind
			? eq(storeWorkItems.workKind, options.workKind)
			: undefined,
		options.objectiveId
			? eq(storeWorkItems.objectiveId, options.objectiveId)
			: undefined,
		options.workClass
			? eq(storeWorkItems.workClass, options.workClass)
			: undefined,
		// The org's dominant owner otherwise fills every page, so an owner's
		// items must be selected before paging, not filtered from a page.
		options.accountableOwnerId
			? eq(storeWorkItems.accountableOwnerId, options.accountableOwnerId)
			: undefined,
		options.objectiveLinked === undefined
			? undefined
			: options.objectiveLinked
				? isNotNull(storeWorkItems.objectiveId)
				: isNull(storeWorkItems.objectiveId),
		workItemIdFilter(db, options.idPrefix),
		titleSubstringFilter(db, titleContains),
		workTextFilter(db, options.searchText),
		options.priority
			? eq(storeWorkItems.priority, options.priority)
			: undefined,
		options.customerVisiblePreFilter
			? and(
					sql`${jsonRead(db, storeWorkItems.metadata, ["agentSession"])} IS NULL`,
					or(
						sql`${jsonRead(db, storeWorkItems.metadata, ["purposeContext"])} IS NULL`,
						notInArray(
							sql`${jsonRead(db, storeWorkItems.metadata, ["purposeContext"])}`,
							[...INTERNAL_WORK_PURPOSE_CONTEXTS],
						),
					),
				)
			: undefined,
		options.mattersThrough
			? or(
					inArray(storeWorkItems.priority, ["urgent", "high"]),
					and(
						isNotNull(storeWorkItems.deadline),
						lte(storeWorkItems.deadline, options.mattersThrough),
					),
					and(
						isNotNull(storeWorkItems.dueDate),
						lte(storeWorkItems.dueDate, options.mattersThrough),
					),
				)
			: undefined,
		options.needsProject
			? and(
					isNull(storeWorkItems.projectId),
					sql`${jsonRead(db, storeWorkItems.metadata, ["needsProject"], "boolean")} = ${coreStore(db) === "d1" ? sql`1` : sql`true`}`,
				)
			: undefined,
		options.awaitingApprovalBy
			? and(
					eq(storeWorkItems.disposition, "accepted"),
					isNotNull(storeWorkItems.handedInAt),
					eq(storeWorkItems.reviewPolicy, "approval"),
					eq(storeWorkItems.reviewerType, "user"),
					eq(storeWorkItems.reviewerId, options.awaitingApprovalBy),
				)
			: undefined,
		// A never-updated row's last change is its creation.
		options.changedSince
			? gte(
					sql`COALESCE(${storeWorkItems.updatedAt}, ${storeWorkItems.createdAt})`,
					options.changedSince,
				)
			: undefined,
		options.changedUntil
			? lte(
					sql`COALESCE(${storeWorkItems.updatedAt}, ${storeWorkItems.createdAt})`,
					options.changedUntil,
				)
			: undefined,
		options.openOrFinishedSince
			? or(
					inArray(storeWorkItems.disposition, ["proposed", "accepted"]),
					and(
						eq(storeWorkItems.disposition, "completed"),
						gte(
							sql`COALESCE(${storeWorkItems.completedAt}, ${storeWorkItems.landedAt})`,
							options.openOrFinishedSince,
						),
					),
				)
			: undefined,
	];
	// Drive D1 search and targeted refresh from the requested row IDs.
	const orgFilter =
		(options.searchText !== undefined || options.workItemIds) &&
		coreStore(db) === "d1"
			? sql`${sqliteIndexHint(db, storeWorkItems.orgId)} = ${options.orgId}`
			: eq(storeWorkItems.orgId, options.orgId);
	const where = and(orgFilter, ...filters);
	return {
		where,
		filtered: filters.some((filter) => filter !== undefined),
		defaultLane,
	};
}
