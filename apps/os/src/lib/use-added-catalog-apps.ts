import { useInfiniteQuery } from "@tanstack/react-query";
import { useEffect, useMemo } from "react";
import { installedAppsQueryOptions } from "@/lib/query-options/apps";

export type AddedCatalogApps = {
	/** The organization's app for each catalog entry it was added from. */
	byCatalogId: ReadonlyMap<string, string>;
	isPending: boolean;
};

/**
 * Which catalog apps this organization already has. Catalog reads are shared
 * between organizations, so this comes from the installed apps list.
 */
export function useAddedCatalogApps(): AddedCatalogApps {
	const { data, isPending, hasNextPage, isFetching, isError, fetchNextPage } =
		useInfiniteQuery(installedAppsQueryOptions());
	useEffect(() => {
		if (hasNextPage && !isFetching && !isError) void fetchNextPage();
	}, [hasNextPage, isFetching, isError, fetchNextPage]);
	const byCatalogId = useMemo(
		() =>
			new Map(
				data?.pages.flatMap((page) =>
					page.data.flatMap((app): [string, string][] =>
						app.catalogAppId ? [[app.catalogAppId, app.id]] : [],
					),
				),
			),
		[data],
	);
	return { byCatalogId, isPending: isPending || (hasNextPage && !isError) };
}
