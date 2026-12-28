import { and, asc, gt, isNull, sql } from "drizzle-orm";
import { projects } from "../../schema-pg/tables/work";
import type { DbQueryClient } from "../../query-client";
import { type Project } from "../../schema/projects";

export const RECURRING_WORK_PROJECT_PAGE_SIZE = 500;

/**
 * One page, ordered by id, of projects across organizations that declare
 * recurring Work in metadata. Pass the last id of a full page as `afterId`;
 * a page shorter than `limit` is the last.
 */
export async function listProjectsWithRecurringWork(
	db: DbQueryClient,
	{
		afterId,
		limit = RECURRING_WORK_PROJECT_PAGE_SIZE,
	}: { afterId?: string; limit?: number } = {},
): Promise<Project[]> {
	return db
		.select()
		.from(projects)
		.where(
			and(
				isNull(projects.archivedAt),
				afterId === undefined ? undefined : gt(projects.id, afterId),
				sql`CASE WHEN jsonb_typeof(${projects.metadata} -> 'recurringWork') = 'array' THEN jsonb_array_length(${projects.metadata} -> 'recurringWork') ELSE 0 END > 0`,
			),
		)
		.orderBy(asc(projects.id))
		.limit(limit);
}

/** Every such project, fetched page by page until a short page. */
export async function* iterateProjectsWithRecurringWork(
	db: DbQueryClient,
	limit = RECURRING_WORK_PROJECT_PAGE_SIZE,
): AsyncGenerator<Project> {
	let afterId: string | undefined;
	for (;;) {
		const page = await listProjectsWithRecurringWork(db, { afterId, limit });
		yield* page;
		const last = page.at(-1);
		if (!last || page.length < limit) return;
		afterId = last.id;
	}
}
