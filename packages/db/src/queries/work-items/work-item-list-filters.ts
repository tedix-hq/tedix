import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import { type WorkExecutorReference } from "@tedix/api-contract/schemas/work-attempts";
import { and, eq, exists, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { anyIds, coreStore, sqliteIndexHint } from "../../core-store/dialect";
import { projects } from "../../schema/projects";
import type {
	WorkItemClass,
	WorkItemKind,
	WorkItemPriority,
} from "../../schema/work-item-enums";
import { type WorkItem, workItems } from "../../schema/work-items";
import { workGroupFilter } from "./work-group-filter";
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
	const { clauses: dispatchClauses, defaultLane } =
		buildWorkItemDispatchClauses(db, options);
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
		...dispatchClauses,
		...buildWorkItemBoardClauses(db, options),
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
