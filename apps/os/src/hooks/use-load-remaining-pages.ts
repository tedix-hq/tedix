import { useEffect } from "react";

/**
 * Reads every remaining page of a `useInfiniteQuery` result, one page at a
 * time, and stops after a failed page so the screen can offer a retry.
 * `data` is a dependency so a page that arrives before React renders the
 * fetching state still starts the next read.
 */
export function useLoadRemainingPages({
	data,
	hasNextPage,
	isFetching,
	isFetchNextPageError,
	fetchNextPage,
}: {
	data: unknown;
	hasNextPage: boolean;
	isFetching: boolean;
	isFetchNextPageError: boolean;
	fetchNextPage: () => Promise<unknown>;
}) {
	useEffect(() => {
		if (hasNextPage && !isFetching && !isFetchNextPageError)
			void fetchNextPage();
	}, [data, hasNextPage, isFetching, isFetchNextPageError, fetchNextPage]);
}
