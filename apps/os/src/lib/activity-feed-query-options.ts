import { osQuery } from "@/lib/os-query-options";
import { TEDIS_FEED_PAGE_SIZE } from "@tedix/api-contract/schemas/work-activity";
import { ACTIVITY_RESULT_OUTCOMES } from "@tedix/api-contract/schemas/work-factory-projections";

type Cursor = { at: string; id: string } | undefined;

export function activityWorkPagesQueryOptions(
	projectId: string | undefined,
	pageSize: number,
	feedActor?: "tedis",
) {
	return osQuery.workItems.listActivity.infiniteOptions({
		input: (cursor: Cursor) => ({
			projectId,
			limit: feedActor ? TEDIS_FEED_PAGE_SIZE : pageSize,
			cursor,
			feedActor,
		}),
		initialPageParam: undefined as Cursor,
		getNextPageParam: (page) => page.nextCursor ?? undefined,
	});
}

export function activityResultPagesQueryOptions(
	projectId: string | undefined,
	pageSize: number,
	feedActor?: "tedis",
) {
	return osQuery.workItems.listAttemptProjection.infiniteOptions({
		input: (cursor: Cursor) => ({
			projectId,
			limit: feedActor ? TEDIS_FEED_PAGE_SIZE : pageSize,
			cursor,
			feedActor,
			includeLaneState: feedActor ? false : undefined,
			outcomes: [...ACTIVITY_RESULT_OUTCOMES],
		}),
		initialPageParam: undefined as Cursor,
		getNextPageParam: (page) => page.nextCursor ?? undefined,
	});
}
