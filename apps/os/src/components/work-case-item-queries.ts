import { useQueries, useQuery } from "@tanstack/react-query";
import { workItemState } from "@/components/work-item-state";
import {
	workItemDetailQueryOptions,
	workItemListQueryOptions,
	workItemsReadinessQueryOptions,
} from "@/lib/query-options/work";
import { workMapQueryOptions } from "@/lib/query-options/work-operations";

/** Typed text shorter than this lists the project's tasks instead of searching. */
const TASK_SEARCH_MIN = 2;

/** Tasks to offer for attaching: the project's own, or a title search across the organization. */
export function useCaseItemOptions(
	projectId: string | null,
	search: string,
	attached: ReadonlySet<string>,
) {
	const text = search.trim();
	const searching = text.length >= TASK_SEARCH_MIN;
	const tasks = useQuery(
		workItemListQueryOptions({
			limit: 20,
			...(searching ? { titleContains: text } : {}),
			...(!searching && projectId ? { projectId } : {}),
		}),
	);
	return {
		options: (tasks.data?.data ?? [])
			.filter((item) => !attached.has(item.id))
			.map((item) => ({ value: item.id, label: item.title })),
		isPending: tasks.isPending,
		isError: tasks.isError,
		refetch: tasks.refetch,
	};
}

export function useCaseItemDetails(ids: string[]) {
	const reads = useQueries({
		queries: ids.map((id) => workItemDetailQueryOptions(id)),
	});
	const map = useQuery(workMapQueryOptions(12));
	const readiness = useQuery({
		...workItemsReadinessQueryOptions(ids),
		enabled: ids.length > 0,
	});
	const attempts = new Map(
		(map.data?.items ?? []).map((item) => [item.id, item.attemptState]),
	);
	const checks = new Map(
		(readiness.data?.data ?? []).map((row) => [row.workItem.id, row.readiness]),
	);
	return new Map(
		ids.map((id, index) => {
			const item = reads[index]?.data?.workItem;
			return [
				id,
				{
					title: item?.title,
					state: workItemState({
						disposition: item?.disposition,
						attemptState: attempts.get(id),
						readiness: checks.get(id),
					}),
				},
			];
		}),
	);
}
