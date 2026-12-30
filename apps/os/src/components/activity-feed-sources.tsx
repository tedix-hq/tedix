import { OS_COPY } from "@/shared/os-copy";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { workRefreshOptions } from "@/lib/work-refresh";
import { WorkReadReporter } from "@/components/work-read-region";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ActivityFeedItem } from "@tedix/api-contract/schemas/os-activity-feed";
import { operationalContextQueryOptions } from "@/lib/query-options/admin";
import {
	activityWorkPagesQueryOptions,
	activityResultPagesQueryOptions,
} from "@/lib/activity-feed-query-options";
import { useWorkPrincipalNames } from "@/components/work-operations-shared";
import { useOsLocale } from "@/lib/use-os-locale";
import {
	resultFeedItems,
	workFeedItems,
} from "@tedix/api-contract/utils/activity-feed-items";

export interface FeedSourceState {
	items: ActivityFeedItem[];
	loading: boolean;
	failed: boolean;
	more: boolean;
	settledRequest?: number;
}

/** Each reader retains its own canonical cursor; rank never becomes a pagination cursor. */
export function ActivityFeedSources({
	sourceId,
	projectId,
	pageSize,
	feedActor,
	request,
	onUpdate,
}: {
	sourceId: string;
	projectId?: string;
	pageSize: number;
	feedActor?: "tedis";
	request: number;
	onUpdate: (projectId: string, state: FeedSourceState) => void;
}) {
	const locale = useOsLocale();
	const context = useQuery(operationalContextQueryOptions());
	const names = useWorkPrincipalNames(context.data?.organization.id);
	const work = useInfiniteQuery({
		...activityWorkPagesQueryOptions(projectId, pageSize, feedActor),
		...workRefreshOptions,
	});
	const results = useInfiniteQuery({
		...activityResultPagesQueryOptions(projectId, pageSize, feedActor),
		...workRefreshOptions,
	});
	const items = useMemo(
		() => [
			...workFeedItems(
				work.data?.pages.flatMap((p) => p.events) ?? [],
				projectId ?? null,
				names,
				OS_COPY.feed,
			),
			...resultFeedItems(
				results.data?.pages.flatMap((p) => p.data) ?? [],
				OS_COPY.feed,
			),
		],
		[work.data, results.data, projectId, locale, names],
	);
	const loading =
		work.isLoading ||
		results.isLoading ||
		work.isFetchingNextPage ||
		results.isFetchingNextPage;
	const failed = work.isError || results.isError;
	const more = work.hasNextPage || results.hasNextPage;
	const workPages = work.data?.pages.length ?? 0;
	const resultPages = results.data?.pages.length ?? 0;
	const lastRequest = useRef(request);
	const [completed, setCompleted] = useState({
		request,
		workPages,
		resultPages,
		workErrorAt: work.errorUpdatedAt,
		resultErrorAt: results.errorUpdatedAt,
	});
	// Publish completion together with the new rows, even if the fetch promise
	// resolves before the query observers deliver their updated data.
	const settledRequest =
		workPages >= completed.workPages &&
		resultPages >= completed.resultPages &&
		work.errorUpdatedAt >= completed.workErrorAt &&
		results.errorUpdatedAt >= completed.resultErrorAt
			? completed.request
			: undefined;
	useEffect(
		() =>
			onUpdate(sourceId, {
				items,
				loading,
				failed,
				more,
				settledRequest,
			}),
		[sourceId, items, loading, failed, more, settledRequest, onUpdate],
	);
	useEffect(() => {
		// A live refresh must finish before it is safe to advance its cursor.
		if (request <= lastRequest.current || work.isFetching || results.isFetching)
			return;
		lastRequest.current = request;
		void Promise.all([
			work.hasNextPage ? work.fetchNextPage() : work,
			results.hasNextPage ? results.fetchNextPage() : results,
		]).then(([nextWork, nextResults]) =>
			setCompleted({
				request,
				workPages: nextWork.data?.pages.length ?? 0,
				resultPages: nextResults.data?.pages.length ?? 0,
				workErrorAt: nextWork.errorUpdatedAt,
				resultErrorAt: nextResults.errorUpdatedAt,
			}),
		);
	}, [
		request,
		work.isFetching,
		results.isFetching,
		work.hasNextPage,
		results.hasNextPage,
		work.fetchNextPage,
		results.fetchNextPage,
	]);
	return (
		<>
			<WorkReadReporter query={work} />
			<WorkReadReporter query={results} />
		</>
	);
}
