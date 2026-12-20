import { and, asc, desc, eq, exists, inArray, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { anyIds, sqliteIndexHint } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import type { WorkItemDisposition } from "../../schema/work-item-enums";
import {
	type WorkItemRelation,
	workItemRelations,
	workItems,
} from "../../schema/work-items";
import { dependencyBlocks } from "./dependency-readiness";

export interface WorkItemDependencyRow {
	id: string;
	title: string;
	disposition: WorkItemDisposition;
}

const WORK_ITEM_DEPENDENCY_LIMIT = 200;

export async function queryWorkItemBlockers(
	db: DbQueryClient,
	workItemId: string,
	orgId: string,
	options?: { blockerWorkItemId: string },
): Promise<WorkItemDependencyRow[]> {
	const items = coreTable(db, workItems);
	const relations = coreTable(db, workItemRelations);
	return (
		db
			.select({
				id: items.id,
				title: items.title,
				disposition: items.disposition,
			})
			.from(relations)
			.innerJoin(
				items,
				and(
					eq(items.id, relations.fromWorkItemId),
					eq(items.orgId, relations.orgId),
				),
			)
			.where(
				and(
					eq(relations.toWorkItemId, workItemId),
					eq(relations.relationType, "blocks"),
					eq(relations.orgId, orgId),
					options
						? eq(relations.fromWorkItemId, options.blockerWorkItemId)
						: undefined,
				),
			)
			// A capped read must still expose a pending blocker to the dispatch gate.
			.orderBy(
				asc(inArray(items.disposition, ["completed", "cancelled"])),
				asc(items.createdAt),
				asc(items.id),
			)
			.limit(options ? 1 : WORK_ITEM_DEPENDENCY_LIMIT)
	);
}

export function listActiveWorkItemBlockers(
	db: DbQueryClient,
	orgId: string,
	workItemIds: readonly string[],
	scope?: { projectId: string; limit: number },
) {
	const items = coreTable(db, workItems);
	const relations = coreTable(db, workItemRelations);
	return db
		.select({
			workItemId: relations.toWorkItemId,
			id: items.id,
			title: items.title,
		})
		.from(relations)
		.innerJoin(
			items,
			and(
				eq(items.id, relations.fromWorkItemId),
				eq(items.orgId, relations.orgId),
			),
		)
		.where(
			and(
				// For a bounded group page, seek its incoming edges by target.
				scope
					? sql`${sqliteIndexHint(db, relations.orgId)} = ${orgId}`
					: eq(relations.orgId, orgId),
				anyIds(db, relations.toWorkItemId, workItemIds),
				scope ? eq(items.projectId, scope.projectId) : undefined,
				eq(relations.relationType, "blocks"),
				dependencyBlocks(
					db,
					{
						orgId: relations.orgId,
						fromId: relations.fromWorkItemId,
						toId: relations.toWorkItemId,
						metadata: relations.metadata,
					},
					items,
				),
			),
		)
		.orderBy(asc(items.createdAt), asc(items.id))
		.limit(scope?.limit ?? 1000);
}

export async function findWorkItemsBlockedBy(
	db: DbQueryClient,
	blockerWorkItemId: string,
	orgId: string,
): Promise<WorkItemDependencyRow[]> {
	const items = coreTable(db, workItems);
	const relations = coreTable(db, workItemRelations);
	return db
		.select({
			id: items.id,
			title: items.title,
			disposition: items.disposition,
		})
		.from(relations)
		.innerJoin(
			items,
			and(
				eq(items.id, relations.toWorkItemId),
				eq(items.orgId, relations.orgId),
			),
		)
		.where(
			and(
				eq(relations.fromWorkItemId, blockerWorkItemId),
				eq(relations.relationType, "blocks"),
				// Seek the blocker's edges rather than scanning the tenant's edges.
				sql`${sqliteIndexHint(db, relations.orgId)} = ${orgId}`,
			),
		)
		.orderBy(
			asc(inArray(items.disposition, ["completed", "cancelled"])),
			asc(items.createdAt),
			asc(items.id),
		)
		.limit(WORK_ITEM_DEPENDENCY_LIMIT);
}

export interface WorkItemRelationRow {
	relation: WorkItemRelation;
	fromTitle: string;
	toTitle: string;
}

export async function listWorkItemRelations(
	db: DbQueryClient,
	params: {
		orgId: string;
		workItemId?: string;
		projectId?: string;
		limit?: number;
		offset?: number;
	},
): Promise<{ relations: WorkItemRelation[]; truncated: boolean }> {
	const items = coreTable(db, workItems);
	const relations = coreTable(db, workItemRelations);
	const limit = Math.min(500, Math.max(1, params.limit ?? 200));
	const rows = await db
		.select()
		.from(relations)
		.where(
			and(
				eq(relations.orgId, params.orgId),
				params.workItemId
					? eq(relations.fromWorkItemId, params.workItemId)
					: undefined,
				params.projectId
					? exists(
							db
								.select({ id: items.id })
								.from(items)
								.where(
									and(
										eq(items.id, relations.fromWorkItemId),
										eq(items.orgId, params.orgId),
										eq(items.projectId, params.projectId),
									),
								)
								.limit(1),
						)
					: undefined,
			),
		)
		.orderBy(
			params.workItemId ? desc(relations.createdAt) : asc(relations.createdAt),
			relations.id,
		)
		.limit(limit + 1)
		.offset(params.offset ?? 0);
	return { relations: rows.slice(0, limit), truncated: rows.length > limit };
}
