import type { AppStarterSummary } from "@tedix/api-contract/schemas/os-blueprint-management";
import { hasWords } from "@tedix/api-contract/utils/search-words";
import { useInfiniteQuery } from "@tanstack/react-query";
import { useEffect, useMemo } from "react";
import { BUILTIN_APP_STARTERS } from "@/lib/builtin-app-starters";
import { starterAliases } from "@/lib/search-aliases";
import { osQuery } from "@/lib/os-query-options";

export function matchAppStarters(starters: AppStarterSummary[], text: string) {
	const words = text.replace(/[^\p{L}\p{N}]+/gu, " ");
	return starters.filter(
		({ name, appName, description, templateDescription }) =>
			hasWords(
				`${name} ${appName} ${description ?? ""} ${templateDescription ?? ""} ${starterAliases(appName)}`,
				words,
			),
	);
}

/** The saved templates, plus each built-in app no template is already named as. */
export function withBuiltinAppStarters(starters: AppStarterSummary[]) {
	const names = new Set(starters.map(({ appName }) => appName.toLowerCase()));
	return [
		...starters,
		...BUILTIN_APP_STARTERS.filter(
			({ appName }) => !names.has(appName.toLowerCase()),
		),
	];
}

export function useAppStarterCatalog(enabled: boolean) {
	const query = useInfiniteQuery({
		...osQuery.osWorkspaces.blueprints.appStarters.infiniteOptions({
			input: (after: string | undefined) => ({ after }),
			initialPageParam: undefined,
			getNextPageParam: (page) => page.next,
		}),
		enabled,
		staleTime: 30_000,
	});
	const { data, hasNextPage, isFetching, isError, fetchNextPage } = query;
	useEffect(() => {
		if (enabled && hasNextPage && !isFetching && !isError) void fetchNextPage();
	}, [enabled, hasNextPage, isFetching, isError, fetchNextPage]);
	const starters = useMemo(() => {
		const all = data?.pages.flatMap(({ items }) => items) ?? [];
		const copied = new Set(all.flatMap(({ sourceIds }) => sourceIds));
		return all
			.filter(({ from, id }) => from === "organization" || !copied.has(id))
			.sort((a, b) => a.name.localeCompare(b.name));
	}, [data]);
	return {
		query,
		starters,
		loading: query.isPending || (hasNextPage && !isError),
	};
}
