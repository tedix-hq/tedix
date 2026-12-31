import { anyIds } from "../../core-store/pg-sql";
import { workItemOrgCounts, workItems } from "../../schema-pg/tables/work";
import type { DbQueryClient } from "../../query-client";
import { selectedStoredColumns } from "./factory-state";
import { normalizeWorkItemRow } from "./normalization";
import { and, desc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import type { WorkItemKind } from "../../schema/work-item-enums";
import { type WorkItem, workItemStoredColumns } from "../../schema/work-items";
import { laneRetryGrants } from "./attempt-limit";
import { buildWorkItemListOrder } from "./work-item-list-clauses";
import {
	buildWorkItemListFilters,
	type ListWorkItemsPageOptions,
} from "./work-item-list-filters";
import { titleWordsFilter } from "./work-item-search";

export interface ListWorkItemsOptions {
	orgId: string;
	projectId?: string | null;
	parentWorkItemId?: string | null;
	disposition?: WorkItem["disposition"];
	workKind?: WorkItemKind;
	limit?: number;
}

export async function listWorkItems(
	db: DbQueryClient,
	options: ListWorkItemsOptions,
): Promise<WorkItem[]> {
	const storeWorkItems = workItems;
	const rows = await db
		.select(selectedStoredColumns(workItems, workItemStoredColumns))
		.from(storeWorkItems)
		.where(
			and(
				eq(storeWorkItems.orgId, options.orgId),
				options.projectId === undefined
					? undefined
					: options.projectId === null
						? isNull(storeWorkItems.projectId)
						: eq(storeWorkItems.projectId, options.projectId),
				options.parentWorkItemId === undefined
					? undefined
					: options.parentWorkItemId === null
						? isNull(storeWorkItems.parentWorkItemId)
						: eq(storeWorkItems.parentWorkItemId, options.parentWorkItemId),
				options.disposition
					? eq(storeWorkItems.disposition, options.disposition)
					: undefined,
				options.workKind
					? eq(storeWorkItems.workKind, options.workKind)
					: undefined,
			),
		)
		.orderBy(desc(storeWorkItems.createdAt))
		.limit(options.limit ?? 100);
	return rows.map(normalizeWorkItemRow);
}

export interface ListWorkItemsPageResult {
	data: Array<WorkItem & { attemptGrantCount?: number }>;
	/** Exact `COUNT(*)` over the filtered set — never a window size. */
	total: number;
}

/**
 * One board page with EVERY filter applied in SQL and an exact count.
 *
 * The predecessor read a fixed 1,000-row window and then filtered and paged it
 * in memory, so `total` reported the window size, `idPrefix` could not see a row
 * older than the newest 1,000 of its disposition, and every count was a
 * count-within-the-window. It lied coherently, which is why two remediation
 * cohorts were sized 9x and 13x too small before anyone noticed. Nothing here
 * may reintroduce a prefetch: the ORDER BY carries `id` as a deterministic
 * tie-break so offset pages stay stable across equal `created_at` values.
 */
export async function listWorkItemsPage(
	db: DbQueryClient,
	options: ListWorkItemsPageOptions,
	maxLimit = 100,
): Promise<ListWorkItemsPageResult> {
	const storeWorkItems = workItems;
	const limit = Math.min(
		Math.max(Math.trunc(options.limit ?? 50), 1),
		maxLimit,
	);
	const offset = Math.max(Math.trunc(options.offset ?? 0), 0);
	const { page, listOrder, filtered, defaultLane, where, orgCount } =
		buildWorkListPageIds(db, options, limit, offset);
	const rows = await db
		.select({
			...selectedStoredColumns(workItems, workItemStoredColumns),
			pageTotal: page.pageTotal,
			...(options.dispatchReadyOnly
				? {
						attemptGrantCount: laneRetryGrants(db)
							.mapWith(Number)
							.as("attempt_grant_count"),
					}
				: {}),
		})
		.from(page)
		.innerJoin(storeWorkItems, eq(storeWorkItems.id, page.id))
		.orderBy(...listOrder);
	let total = Number(rows[0]?.pageTotal ?? 0);
	if (rows.length === 0 && offset > 0) {
		const [counted] = await (filtered
			? db
					.select({ total: sql<number>`count(*)` })
					.from(storeWorkItems)
					.where(where)
			: orgCount);
		total = Number(counted?.total ?? 0);
	}
	return {
		data: rows.map((row) => {
			const { pageTotal: _pageTotal, attemptGrantCount, ...item } = row;
			return {
				...normalizeWorkItemRow(
					defaultLane && !item.executorType && !item.executorId
						? {
								...item,
								executorType: "external_agent",
								executorId: "any-local",
							}
						: item,
				),
				...(attemptGrantCount === undefined ? {} : { attemptGrantCount }),
			};
		}),
		total,
	};
}

/** Count and order narrow rows before fetching descriptions, contracts or readiness. */
export function buildWorkListPageIds(
	db: DbQueryClient,
	options: ListWorkItemsPageOptions,
	limit: number,
	offset = 0,
) {
	const { where, filtered, defaultLane } = buildWorkItemListFilters(
		db,
		options,
	);
	const listOrder = buildWorkItemListOrder(db, options);
	const orgCount = db
		.select({ total: workItemOrgCounts.total })
		.from(workItemOrgCounts)
		.where(eq(workItemOrgCounts.orgId, options.orgId));
	const page = db
		.select({
			id: workItems.id,
			pageTotal: (filtered
				? sql<number>`count(*) over ()`
				: sql<number>`(${orgCount})`
			)
				.mapWith(Number)
				.as("page_total"),
		})
		.from(workItems)
		.where(where)
		.orderBy(...listOrder)
		.limit(limit)
		.offset(offset)
		.as("page");
	return { page, listOrder, filtered, defaultLane, where, orgCount };
}

/**
 * Open Work (proposed or accepted) across a set of projects: the most
 * recently updated items, and an exact open count per project. One batch;
 * the project filter uses the org/project/disposition index. With
 * `orSourceIntentPrefix` the list also holds open Work whose source intent
 * starts with it, outside `excludeProjectId`, and `prefixOpen` counts those.
 */
export async function listOpenWorkItemsAcrossProjects(
	db: DbQueryClient,
	params: {
		orgId: string;
		projectIds: string[];
		orSourceIntentPrefix?: string;
		excludeProjectId?: string;
		titleContains?: string;
		limit?: number;
	},
) {
	const storeWorkItems = workItems;
	const { orSourceIntentPrefix } = params;
	if (params.projectIds.length === 0 && !orSourceIntentPrefix)
		return { items: [], counts: [], prefixOpen: 0 };
	if (params.projectIds.length > 80)
		throw new Error("At most 80 projects at once");
	const limit = Math.min(Math.max(Math.trunc(params.limit ?? 30), 1), 100);
	const open = inArray(storeWorkItems.disposition, ["proposed", "accepted"]);
	const prefixed = orSourceIntentPrefix
		? and(
				sql`starts_with(${storeWorkItems.sourceIntentId}, ${orSourceIntentPrefix})`,
				params.excludeProjectId
					? or(
							isNull(storeWorkItems.projectId),
							ne(storeWorkItems.projectId, params.excludeProjectId),
						)
					: undefined,
			)
		: undefined;
	// bound-params: at most 80 projects, checked above.
	const inProjects = anyIds(storeWorkItems.projectId, params.projectIds);
	const where = and(
		eq(storeWorkItems.orgId, params.orgId),
		prefixed ? or(inProjects, prefixed) : inProjects,
		open,
		titleWordsFilter(params.titleContains),
	);
	const [rows, counts, [prefixCount]] = await db.batch([
		db
			.select(selectedStoredColumns(workItems, workItemStoredColumns))
			.from(storeWorkItems)
			.where(where)
			.orderBy(
				desc(
					sql`coalesce(${storeWorkItems.updatedAt}, ${storeWorkItems.createdAt})`,
				),
				desc(storeWorkItems.id),
			)
			.limit(limit),
		db
			.select({
				countProjectId: storeWorkItems.projectId,
				openCount: sql<number>`count(*)`,
			})
			.from(storeWorkItems)
			.where(
				and(
					eq(storeWorkItems.orgId, params.orgId),
					inProjects,
					open,
					titleWordsFilter(params.titleContains),
				),
			)
			.groupBy(storeWorkItems.projectId),
		db
			.select({ openCount: sql<number>`count(*)` })
			.from(storeWorkItems)
			.where(
				and(
					eq(storeWorkItems.orgId, params.orgId),
					prefixed ?? sql`false`,
					open,
					titleWordsFilter(params.titleContains),
				),
			),
	]);
	return {
		items: rows.map(normalizeWorkItemRow),
		counts: counts.map((row) => ({
			projectId: row.countProjectId as string,
			open: Number(row.openCount),
		})),
		prefixOpen: Number(prefixCount?.openCount ?? 0),
	};
}
