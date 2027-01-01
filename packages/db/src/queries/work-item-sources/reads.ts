import {
	TASK_FILE_PROVIDER,
	TaskFileSchema,
} from "@tedix/api-contract/schemas/task-files";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { workItemSources } from "../../schema-pg/tables/work";
import type {
	WorkItemSource,
	WorkItemSourceState,
} from "../../schema/work-item-sources";

export async function findSource(
	db: DbQueryClient,
	params: {
		orgId: string;
		provider: string;
		externalId: string;
		projectId: string | null;
		workItemId: string | null;
	},
): Promise<WorkItemSource | null> {
	const [row] = await db
		.select()
		.from(workItemSources)
		.where(
			and(
				eq(workItemSources.orgId, params.orgId),
				eq(workItemSources.provider, params.provider),
				eq(workItemSources.externalId, params.externalId),
				params.projectId
					? eq(workItemSources.projectId, params.projectId)
					: isNull(workItemSources.projectId),
				params.workItemId
					? eq(workItemSources.workItemId, params.workItemId)
					: isNull(workItemSources.workItemId),
			),
		)
		.limit(1);
	return row ?? null;
}

export async function listWorkItemSources(
	db: DbQueryClient,
	params: {
		orgId: string;
		projectId?: string;
		workItemId?: string;
		provider?: string;
		states?: WorkItemSourceState[];
		includeTombstoned?: boolean;
		limit?: number;
		offset?: number;
	},
): Promise<{ data: WorkItemSource[]; total: number }> {
	const limit = Math.min(Math.max(params.limit ?? 100, 1), 500);
	const offset = Math.max(params.offset ?? 0, 0);

	const conditions = [eq(workItemSources.orgId, params.orgId)];
	if (params.projectId) {
		conditions.push(eq(workItemSources.projectId, params.projectId));
	}
	if (params.workItemId) {
		conditions.push(eq(workItemSources.workItemId, params.workItemId));
	}
	if (params.provider) {
		conditions.push(eq(workItemSources.provider, params.provider));
	}
	if (params.states?.length) {
		// bound-params: subset of the closed source-state enum
		conditions.push(inArray(workItemSources.state, params.states));
	} else if (!params.includeTombstoned) {
		// Tombstoned rows are evidence, not live context — excluded by default so a
		// brief never renders a dead link.
		conditions.push(sql`${workItemSources.state} != 'tombstoned'`);
	}
	const where = and(...conditions);

	const data = await db
		.select()
		.from(workItemSources)
		.where(where)
		.orderBy(workItemSources.provider, workItemSources.externalId)
		.limit(limit)
		.offset(offset);

	const [counted] = await db
		.select({ total: sql<number>`count(*)`.mapWith(Number) })
		.from(workItemSources)
		.where(where);

	return { data, total: counted?.total ?? 0 };
}

/** Call only after checking access to this task. */
export async function listTaskFiles(
	db: DbQueryClient,
	scope: { orgId: string; workItemId: string },
	offset = 0,
) {
	const { data, total } = await listWorkItemSources(db, {
		...scope,
		provider: TASK_FILE_PROVIDER,
		limit: 50,
		offset,
	});
	return {
		taskFiles: data.flatMap(({ externalId, title, metadata }) => {
			const file = TaskFileSchema.safeParse({
				...metadata,
				fileId: externalId,
				filename: title,
			});
			return file.success ? [file.data] : [];
		}),
		taskFilesNextOffset:
			offset + data.length < total && data.length > 0
				? offset + data.length
				: null,
	};
}

/**
 * Freshness report for an org or one project: how much of the attached context
 * is current, drifted, or gone, and how stale the oldest check is. This is the
 * "index rot" metric — a rising `changed`/`missing` count means the digest is
 * not keeping up with source-change velocity.
 */
export async function getSourceFreshness(
	db: DbQueryClient,
	params: {
		orgId: string;
		projectId?: string;
		workItemId?: string;
		provider?: string;
	},
): Promise<{
	byState: Record<string, number>;
	total: number;
	oldestCheckedAt: string | null;
	neverChecked: number;
}> {
	const conditions = [eq(workItemSources.orgId, params.orgId)];
	if (params.projectId) {
		conditions.push(eq(workItemSources.projectId, params.projectId));
	}
	if (params.workItemId) {
		conditions.push(eq(workItemSources.workItemId, params.workItemId));
	}
	if (params.provider) {
		conditions.push(eq(workItemSources.provider, params.provider));
	}
	const where = and(...conditions);

	const rows = await db
		.select({
			state: workItemSources.state,
			count: sql<number>`count(*)`,
			oldest: sql<string | null>`min(${workItemSources.lastCheckedAt})`,
			never: sql<number>`sum(case when ${workItemSources.lastCheckedAt} is null then 1 else 0 end)`,
		})
		.from(workItemSources)
		.where(where)
		.groupBy(workItemSources.state);

	const byState: Record<string, number> = {};
	let total = 0;
	let neverChecked = 0;
	let oldestCheckedAt: string | null = null;
	for (const row of rows) {
		byState[row.state] = Number(row.count);
		total += Number(row.count);
		neverChecked += Number(row.never ?? 0);
		if (row.oldest && (!oldestCheckedAt || row.oldest < oldestCheckedAt)) {
			oldestCheckedAt = row.oldest;
		}
	}
	return { byState, total, oldestCheckedAt, neverChecked };
}
