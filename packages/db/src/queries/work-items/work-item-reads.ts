import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import { selectedStoredColumns } from "./factory-state";
import { normalizeWorkItemRow } from "./normalization";
import { and, eq } from "drizzle-orm";
import { anyIds } from "../../core-store/dialect";
import {
	type WorkItem,
	workItems,
	workItemStoredColumns,
} from "../../schema/work-items";

export async function getWorkItemById(
	db: DbQueryClient,
	workItemId: string,
	orgId?: string,
): Promise<WorkItem | null> {
	const storeWorkItems = coreTable(db, workItems);
	const row =
		(
			await db
				.select(selectedStoredColumns(db, workItems, workItemStoredColumns))
				.from(storeWorkItems)
				.where(
					and(
						eq(storeWorkItems.id, workItemId),
						orgId ? eq(storeWorkItems.orgId, orgId) : undefined,
					),
				)
				.limit(1)
		)[0] ?? null;
	return row ? normalizeWorkItemRow(row) : null;
}

export async function getWorkItemsByIds(
	db: DbQueryClient,
	params: { orgId: string; ids: string[] },
): Promise<WorkItem[]> {
	const storeWorkItems = coreTable(db, workItems);
	if (!params.ids.length) return [];
	const rows = await db
		.select(selectedStoredColumns(db, workItems, workItemStoredColumns))
		.from(storeWorkItems)
		.where(
			and(
				eq(storeWorkItems.orgId, params.orgId),
				anyIds(db, storeWorkItems.id, params.ids),
			),
		);
	return rows.map(normalizeWorkItemRow);
}

/** Resolve the idempotency key used by Home and other durable producers. */
export async function getWorkItemBySourceIntentId(
	db: DbQueryClient,
	params: { orgId: string; sourceIntentId: string },
): Promise<WorkItem | null> {
	const storeWorkItems = coreTable(db, workItems);
	const row =
		(
			await db
				.select(selectedStoredColumns(db, workItems, workItemStoredColumns))
				.from(storeWorkItems)
				.where(
					and(
						eq(storeWorkItems.orgId, params.orgId),
						eq(storeWorkItems.sourceIntentId, params.sourceIntentId),
					),
				)
				.limit(1)
		)[0] ?? null;
	return row ? normalizeWorkItemRow(row) : null;
}
