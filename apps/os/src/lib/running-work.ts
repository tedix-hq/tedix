import { useQueries } from "@tanstack/react-query";
import type { WorkAttemptProjectionSchema } from "@tedix/api-contract/schemas/work-factory-projections";
import type * as z from "zod";
import { formatCount } from "@/lib/format";
import { osQuery } from "@/lib/os-query-options";
import { workRefreshOptions } from "@/lib/work-refresh";

export type RunningWorkRow = z.infer<typeof WorkAttemptProjectionSchema>;

/**
 * The one read behind every "running now" list and count. The server leaves
 * out a run whose agent stopped reporting, and announces when it closes one.
 */
export const runningWorkQueryOptions = (projectId?: string) => ({
	...osQuery.workItems.listAttemptProjection.queryOptions({
		input: { projectId, live: true, includeLaneState: false, limit: 100 },
	}),
	...workRefreshOptions,
});

function lastActivity({ attempt, lastStep }: RunningWorkRow) {
	return Math.max(lastStep?.at ?? 0, Date.parse(attempt.startedAt));
}

/** One row per task, newest activity first. */
export function runningWorkRows(rows: readonly RunningWorkRow[]) {
	return [...new Map(rows.map((row) => [row.workItem.id, row])).values()].sort(
		(a, b) =>
			lastActivity(b) - lastActivity(a) ||
			a.workItem.id.localeCompare(b.workItem.id),
	);
}

/** Work with a run in progress: everywhere, or in the given projects. */
export function useRunningWork(projectIds?: readonly string[]) {
	const queries = useQueries({
		queries: (projectIds ?? [undefined]).map((id) =>
			runningWorkQueryOptions(id),
		),
	});
	const failed = queries.find((query) => query.isError);
	return {
		rows: runningWorkRows(queries.flatMap((query) => query.data?.data ?? [])),
		/** Every list has loaded at least once, so the count is whole. */
		ready: queries.every((query) => query.data),
		more: queries.some((query) => query.data?.hasMore),
		pending: queries.some((query) => query.isPending),
		paused: queries.some((query) => query.isPaused),
		error: failed?.error ?? null,
		fetching: queries.some((query) => query.isFetching),
		refetch: () => Promise.all(queries.map((query) => query.refetch())),
	};
}

/** The number shown beside "running now" on every page. */
export function runningCount({
	rows,
	more,
}: {
	rows: readonly unknown[];
	more: boolean;
}) {
	return `${formatCount(rows.length)}${more ? "+" : ""}`;
}
