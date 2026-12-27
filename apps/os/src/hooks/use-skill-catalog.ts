import { useInfiniteQuery } from "@tanstack/react-query";
import { useLoadRemainingPages } from "@/hooks/use-load-remaining-pages";
import { skillCatalogPagesQueryOptions } from "@/lib/query-options/skills";

/** The most skills the API returns at once. */
const SKILL_CATALOG_PAGE_SIZE = 200;

/**
 * Every skill that is not archived or an improvement copy, read again each
 * time a dialog opens. `complete` is false until all pages of that read are in.
 */
export function useSkillCatalog({ enabled = true } = {}) {
	const pages = useInfiniteQuery({
		...skillCatalogPagesQueryOptions(SKILL_CATALOG_PAGE_SIZE, {
			excludeArchived: true,
			excludeImprovements: true,
		}),
		staleTime: 0,
		enabled,
	});
	useLoadRemainingPages(pages);
	return {
		entries: pages.data?.pages.flatMap((page) => page.entries) ?? [],
		complete:
			pages.isSuccess && pages.isFetchedAfterMount && !pages.hasNextPage,
		isError: pages.isError,
	};
}
