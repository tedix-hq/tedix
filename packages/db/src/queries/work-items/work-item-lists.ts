import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import { selectedStoredColumns } from "./factory-state";
import { normalizeWorkItemRow } from "./normalization";
import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { anyIds, jsonRead } from "../../core-store/dialect";
import type { WorkItemKind } from "../../schema/work-item-enums";
import {
	type WorkItem,
	workItemOrgCounts,
	workItems,
	workItemStoredColumns,
} from "../../schema/work-items";
import { laneRetryGrants } from "./attempt-limit";
import {
	buildWorkItemListFilters,
	type ListWorkItemsPageOptions,
} from "./work-item-list-filters";
import { titleSubstringFilter, workTitleRank } from "./work-item-search";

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
	const storeWorkItems = coreTable(db, workItems);
	const rows = await db
		.select(selectedStoredColumns(db, workItems, workItemStoredColumns))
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
): Promise<ListWorkItemsPageResult> {
	const storeWorkItems = coreTable(db, workItems);
	const storeWorkItemOrgCounts = coreTable(db, workItemOrgCounts);
	const limit = Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), 100);
	const offset = Math.max(Math.trunc(options.offset ?? 0), 0);
	const { where, filtered, defaultLane } = buildWorkItemListFilters(
		db,
		options,
	);
	// Priority precedes the existing source, due-date and age ordering.
	const listOrder = options.dispatchReadyOnly
		? [
				sql`CASE ${storeWorkItems.priority} WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END`,
				sql`coalesce(${jsonRead(db, storeWorkItems.metadata, ["source"])}, '') NOT IN ('tedi.start_agent_run', 'os.workspace.start_run')`,
				sql`${storeWorkItems.dueDate} IS NULL`,
				asc(storeWorkItems.dueDate),
				asc(storeWorkItems.createdAt),
				asc(storeWorkItems.id),
			]
		: options.sortBy === "completion"
			? [
					sql`COALESCE(${storeWorkItems.completedAt}, ${storeWorkItems.landedAt}, ${storeWorkItems.updatedAt}, ${storeWorkItems.createdAt}) DESC`,
					desc(storeWorkItems.id),
				]
			: [
					...workTitleRank(db, options.searchText),
					sql`CASE ${storeWorkItems.priority} WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END`,
					desc(storeWorkItems.createdAt),
					desc(storeWorkItems.id),
				];
	// Triggers keep the unfiltered total in one row. Read it in the page
	// statement so the total and the IDs share a snapshot and a round trip.
	const orgCount = db
		.select({ total: storeWorkItemOrgCounts.total })
		.from(storeWorkItemOrgCounts)
		.where(eq(storeWorkItemOrgCounts.orgId, options.orgId));
	// A filtered page carries its exact total in a windowed count over the
	// matching set, computed before LIMIT/OFFSET: the page and the count used
	// to run the same scan as two statements (each read ~34,000 rows per call
	// on Postgres, 29 Nov 2026). The windowed form reads the set once; only an
	// out-of-range page returns no row to carry it and pays a second count.
	// Keep descriptions, metadata and contracts out of the window and sort.
	// Fetch the stored columns only for the IDs on this page.
	const page = db
		.select({
			id: storeWorkItems.id,
			pageTotal: (filtered
				? sql<number>`count(*) over ()`
				: sql<number>`(${orgCount})`
			)
				.mapWith(Number)
				.as("page_total"),
		})
		.from(storeWorkItems)
		.where(where)
		.orderBy(...listOrder)
		.limit(limit)
		.offset(offset)
		.as("page");
	const rows = await db
		.select({
			...selectedStoredColumns(db, workItems, workItemStoredColumns),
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

/**
 * Open Work (proposed or accepted) across a set of projects: the most
 * recently updated items, and an exact open count per project. One batch;
 * the project filter uses the org/project/disposition index.
 */
export async function listOpenWorkItemsAcrossProjects(
	db: DbQueryClient,
	params: {
		orgId: string;
		projectIds: string[];
		titleContains?: string;
		limit?: number;
	},
) {
	const storeWorkItems = coreTable(db, workItems);
	if (params.projectIds.length === 0) return { items: [], counts: [] };
	if (params.projectIds.length > 80)
		throw new Error("At most 80 projects at once");
	const limit = Math.min(Math.max(Math.trunc(params.limit ?? 30), 1), 100);
	const titleContains = params.titleContains?.toLowerCase();
	const where = and(
		eq(storeWorkItems.orgId, params.orgId),
		// bound-params: at most 80 projects, checked above.
		anyIds(db, storeWorkItems.projectId, params.projectIds),
		inArray(storeWorkItems.disposition, ["proposed", "accepted"]),
		titleSubstringFilter(db, titleContains),
	);
	const [rows, counts] = await db.batch([
		db
			.select(selectedStoredColumns(db, workItems, workItemStoredColumns))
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
			.where(where)
			.groupBy(storeWorkItems.projectId),
	]);
	return {
		items: rows.map(normalizeWorkItemRow),
		counts: counts.map((row) => ({
			projectId: row.countProjectId as string,
			open: Number(row.openCount),
		})),
	};
}
