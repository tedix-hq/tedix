import { useQueries } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import {
	workspaceFinishedWorkQueryOptions,
	workspaceOpenWorkQueryOptions,
	WORKSPACE_WORK_PAGE_SIZE,
} from "@/lib/query-options/work";

const pageCount = (total = 0) => Math.ceil(total / WORKSPACE_WORK_PAGE_SIZE);
const FINISHED = ["completed", "cancelled"] as const;
const isOpen = (disposition: string) =>
	disposition === "proposed" || disposition === "accepted";

/**
 * Direct workspace tasks and Work of linked projects. Open Work refreshes
 * live. Finished Work is read one page at a time, newest first, and again
 * only when an item leaves its open list.
 */
export function useWorkspaceWorkItems(
	projectIds: readonly string[],
	filters: {
		since?: string;
		epicId: string;
		status: string;
		search: string;
		archived: boolean;
	},
	workspaceId?: string,
) {
	const scopes = [
		...(workspaceId ? [{ id: null, input: { workspaceId } }] : []),
		...projectIds.map((id) => ({ id, input: { projectId: id } })),
	];
	const openScopes = filters.archived ? [] : scopes;
	const [finishedPages, setFinishedPages] = useState(1);
	const typedSearch = filters.search.trim();
	const [search, setSearch] = useState(typedSearch);
	useEffect(() => {
		const timeout = window.setTimeout(() => setSearch(typedSearch), 250);
		return () => window.clearTimeout(timeout);
	}, [typedSearch]);

	const openFirst = useQueries({
		queries: openScopes.map(({ input }) =>
			workspaceOpenWorkQueryOptions(input, 0, filters.since),
		),
	});
	const openLaterPages = openScopes.flatMap(({ id, input }, index) =>
		Array.from(
			{
				length: Math.max(
					0,
					pageCount(openFirst[index]?.data?.pagination.total) - 1,
				),
			},
			(_, page) => ({ id, input, page: page + 1 }),
		),
	);
	const openLater = useQueries({
		queries: openLaterPages.map(({ input, page }) =>
			workspaceOpenWorkQueryOptions(input, page, filters.since),
		),
	});

	const finishedFilters = {
		openOrFinishedSince: filters.since,
		epicId: filters.epicId === "all" ? undefined : filters.epicId,
		titleContains: search.slice(0, 200) || undefined,
		disposition: filters.archived
			? ("completed" as const)
			: FINISHED.find((status) => status === filters.status),
		archived: filters.archived,
	};
	const finishedFirst = useQueries({
		queries: scopes.map(({ input }) =>
			workspaceFinishedWorkQueryOptions(input, 0, finishedFilters),
		),
	});
	const finishedLaterPages = scopes.flatMap(({ id, input }, index) =>
		Array.from(
			{
				length: Math.max(
					0,
					Math.min(
						finishedPages,
						pageCount(finishedFirst[index]?.data?.pagination.total),
					) - 1,
				),
			},
			(_, page) => ({ id, input, page: page + 1 }),
		),
	);
	const finishedLater = useQueries({
		queries: finishedLaterPages.map(({ input, page }) =>
			workspaceFinishedWorkQueryOptions(input, page, finishedFilters),
		),
	});

	// Work that leaves a project's open list has finished, moved or gone.
	const lastOpen = useRef(new Map<string | null, Set<string>>());
	useEffect(() => {
		openScopes.forEach(({ id }, index) => {
			const pages = [
				openFirst[index],
				...openLater.filter((_, at) => openLaterPages[at]?.id === id),
			];
			// Pages read at different times can briefly miss an item.
			if (pages.some((page) => !page?.isSuccess || page.isFetching)) return;
			const open = new Set(
				pages.flatMap((page) => page?.data?.data.map((item) => item.id) ?? []),
			);
			const before = lastOpen.current.get(id);
			lastOpen.current.set(id, open);
			if (!before || [...before].every((item) => open.has(item))) return;
			void finishedFirst[index]?.refetch();
			finishedLater.forEach((page, at) => {
				if (finishedLaterPages[at]?.id === id) void page.refetch();
			});
		});
	});

	const open = [...openFirst, ...openLater];
	const finished = [...finishedFirst, ...finishedLater];
	const items = [
		...new Map(
			[
				...finished
					.flatMap((query) => query.data?.data ?? [])
					.filter((item) => !isOpen(item.disposition)),
				// Last, so reopened Work shows its current state.
				...open.flatMap((query) => query.data?.data ?? []),
			].map((item) => [item.id, item]),
		).values(),
	];
	const filtered = Object.values(finishedFilters).some(Boolean);

	return {
		items,
		queries: [...open, ...finished],
		loadingOpen: open.some((query) => query.isPending),
		loadingFinished:
			typedSearch !== search || finished.some((query) => query.isPending),
		hasMoreFinished:
			(filters.status === "all" || finishedFilters.disposition !== undefined) &&
			finishedFirst.some(
				(query) => pageCount(query.data?.pagination.total) > finishedPages,
			),
		showMoreFinished: () => setFinishedPages((pages) => pages + 1),
		/** Every Work Item of one project, when no filter narrows the reads. */
		projectTotal: (id: string) => {
			const index = scopes.findIndex((scope) => scope.id === id);
			const finishedTotal = finishedFirst[index]?.data?.pagination.total;
			const openPages = [
				openFirst[index],
				...openLater.filter((_, at) => openLaterPages[at]?.id === id),
			];
			if (
				filtered ||
				finishedTotal === undefined ||
				openPages.some((page) => !page?.data)
			)
				return undefined;
			// The finished read counts accepted Work too, but no proposals.
			return (
				finishedTotal +
				openPages
					.flatMap((page) => page?.data?.data ?? [])
					.filter((item) => item.disposition === "proposed").length
			);
		},
	};
}
