import { anyIds } from "../../core-store/pg-sql";
import {
	projects,
	workItems,
	workItemSources,
} from "../../schema-pg/tables/work";
import type { DbQueryClient } from "../../query-client";
import { type WorkExecutorReference } from "@tedix/api-contract/schemas/work-attempts";
import {
	and,
	eq,
	exists,
	inArray,
	isNotNull,
	isNull,
	ne,
	or,
	sql,
} from "drizzle-orm";
import type {
	WorkItemClass,
	WorkItemKind,
	WorkItemPriority,
} from "../../schema/work-item-enums";
import { type WorkItem } from "../../schema/work-items";
import { workGroupFilter } from "./work-group-filter";
import { excludeConnectionAccessHolders } from "../connection-access/holder";
import type { OsWorkspaceViewer } from "../os-workspaces/workspaces";
import { workSearchWorkspaceVisibility } from "./work-item-search";
import {
	buildWorkItemBoardClauses,
	buildWorkItemDispatchClauses,
} from "./work-item-list-clauses";

export interface ListWorkItemsPageOptions {
	orgId: string;
	executor?: string | string[];
	executorType?: WorkExecutorReference["type"];
	dispatchReadyOnly?: boolean;
	/** The instant `dispatchReadyOnly` compares start dates with; defaults to now. */
	now?: string;
	projectId?: string | null;
	sourceDocumentId?: string;
	workspaceId?: string;
	/** Any of these projects; an empty list matches nothing. */
	projectIds?: readonly string[];
	/** With `projectIds`: also tasks filed directly in this workspace. */
	orWorkspaceId?: string;
	/** Leave out one project's rows before counting and paging. */
	excludeProjectId?: string;
	epicId?: string;
	workItemIds?: readonly string[];
	parentWorkItemId?: string | null;
	disposition?: WorkItem["disposition"];
	/** Leave out rows with this disposition, e.g. proposals still in triage. */
	excludeDisposition?: WorkItem["disposition"];
	openOnly?: boolean;
	archived?: boolean;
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
	workspaceViewer?: OsWorkspaceViewer;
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
	overdueBefore?: { day: string; instant: string };
	dueDays?: { from: string; through: string };
	/** Only work marked as unfiled that still has no project. */
	needsProject?: boolean;
	/** Accepted Work handed in for this user's approval. */
	awaitingApprovalBy?: string;
	/** Keep rows whose last change (updated_at, else created_at) is at or after this instant. */
	changedSince?: string;
	/** Keep rows whose last change (updated_at, else created_at) is at or before this instant. */
	changedUntil?: string;
	openOrFinishedSince?: string;
	/** Newest completion, or newest last change (updated_at, else created_at), first. */
	sortBy?: "completion" | "changed";
	limit?: number;
	offset?: number;
}

export function buildWorkItemListFilters(
	db: DbQueryClient,
	options: ListWorkItemsPageOptions,
) {
	const storeWorkItems = workItems;
	const storeProjects = projects;
	const { clauses: dispatchClauses, defaultLane } =
		buildWorkItemDispatchClauses(db, options);
	const filters = [
		workSearchWorkspaceVisibility(db, options.orgId, options.workspaceViewer),
		options.archived === true
			? and(
					eq(workItems.disposition, "completed"),
					isNotNull(workItems.archivedAt),
				)
			: options.archived === false
				? or(
						ne(workItems.disposition, "completed"),
						isNull(workItems.archivedAt),
					)
				: undefined,
		options.workItemIds
			? anyIds(storeWorkItems.id, options.workItemIds)
			: undefined,
		workGroupFilter(db, options),
		options.sourceDocumentId
			? exists(
					db
						.select({ one: sql`1` })
						.from(workItemSources)
						.where(
							and(
								eq(workItemSources.orgId, options.orgId),
								eq(workItemSources.provider, "tedix-output"),
								eq(workItemSources.externalId, options.sourceDocumentId),
								eq(workItemSources.kind, "document"),
								// Creation records the source on the task, even when the task has a project.
								isNull(workItemSources.projectId),
								isNotNull(workItemSources.workItemId),
								eq(workItemSources.workItemId, storeWorkItems.id),
							),
						),
				)
			: undefined,
		options.workspaceId
			? eq(storeWorkItems.workspaceId, options.workspaceId)
			: undefined,
		options.projectId === undefined
			? undefined
			: options.projectId === null
				? isNull(storeWorkItems.projectId)
				: options.workItemIds
					? sql`${storeWorkItems.projectId} = ${options.projectId}`
					: eq(storeWorkItems.projectId, options.projectId),
		options.projectIds
			? options.orWorkspaceId
				? or(
						anyIds(storeWorkItems.projectId, options.projectIds),
						eq(storeWorkItems.workspaceId, options.orWorkspaceId),
					)
				: anyIds(storeWorkItems.projectId, options.projectIds)
			: undefined,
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
		options.disposition === "proposed"
			? excludeConnectionAccessHolders()
			: undefined,
		options.excludeDisposition
			? ne(storeWorkItems.disposition, options.excludeDisposition)
			: undefined,
		options.openOnly || options.overdueBefore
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
		...dispatchClauses,
		...buildWorkItemBoardClauses(db, options),
	];
	const orgFilter = eq(storeWorkItems.orgId, options.orgId);
	const where = and(orgFilter, ...filters);
	return {
		where,
		filtered: filters.some((filter) => filter !== undefined),
		defaultLane,
	};
}
