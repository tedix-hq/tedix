import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import {
	activeWorkspacesQueryOptions,
	workspacePreferencesQueryOptions,
} from "@/lib/query-options/workspaces";
import { useSetWorkspaceFavorite } from "@/lib/workspace-favorite";
import {
	groupWorkspaceLibrary,
	type WorkspaceLibraryEntry,
} from "@/lib/workspace-library";

/** Initial workspace window; larger loaded libraries expand in 15-row steps. */
const WORKSPACES_VISIBLE_PAGE_SIZE = 15;

export function useWorkspaceLibrary() {
	const [search, setSearch] = useState("");
	const [debouncedSearch, setDebouncedSearch] = useState("");
	const [visibleLimit, setVisibleLimit] = useState(
		WORKSPACES_VISIBLE_PAGE_SIZE,
	);

	// Search on the server across every workspace the member can open.
	useEffect(() => {
		const timeout = window.setTimeout(() => setDebouncedSearch(search), 250);
		return () => window.clearTimeout(timeout);
	}, [search]);
	const normalizedSearch = debouncedSearch.trim() || undefined;
	const workspaces = useQuery({
		...activeWorkspacesQueryOptions(normalizedSearch),
		placeholderData: keepPreviousData,
	});
	// Filter the loaded rows immediately, but wait for the server before
	// showing "no match".
	const searchSettled =
		search.trim() === debouncedSearch.trim() && !workspaces.isFetching;

	const preferences = useQuery(workspacePreferencesQueryOptions());
	const favoriteInFlight = useRef(false);
	const [favoriteRefreshFailed, setFavoriteRefreshFailed] = useState(false);
	const favorite = useSetWorkspaceFavorite({
		onSettled: () => {
			favoriteInFlight.current = false;
		},
		onRefreshFailed: () => setFavoriteRefreshFailed(true),
	});
	const favoritesKnown = preferences.isSuccess && !favoriteRefreshFailed;
	const retryFavorites = async () => {
		const result = await preferences.refetch();
		if (result.isSuccess) setFavoriteRefreshFailed(false);
	};
	const getWorkspacePin = ({
		workspace,
		preference,
	}: WorkspaceLibraryEntry) => {
		const pinned = preference?.favorite ?? false;
		return {
			pinned,
			disabled: !favoritesKnown || favorite.isPending,
			onToggle: () => {
				if (!favoritesKnown || favoriteInFlight.current) return;
				favoriteInFlight.current = true;
				favorite.mutate({ workspaceId: workspace.id, favorite: !pinned });
			},
		};
	};

	const { all } = groupWorkspaceLibrary(
		workspaces.data?.items ?? [],
		preferences.data?.items ?? [],
		search,
	);
	const changeSearch = (value: string) => {
		setVisibleLimit(WORKSPACES_VISIBLE_PAGE_SIZE);
		setSearch(value);
	};
	const showMore = () => {
		setVisibleLimit((limit) =>
			Math.min(limit + WORKSPACES_VISIBLE_PAGE_SIZE, all.length),
		);
	};

	return {
		search,
		normalizedSearch,
		searchSettled,
		changeSearch,
		workspaces,
		preferences,
		favorite,
		favoriteRefreshFailed,
		favoritesKnown,
		retryFavorites,
		getWorkspacePin,
		displayedWorkspaces: all.slice(0, visibleLimit),
		workspaceCount: all.length,
		showWorkspaceCount: all.length > WORKSPACES_VISIBLE_PAGE_SIZE,
		showMore,
	};
}
