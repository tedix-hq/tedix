import { createFileRoute } from "@tanstack/react-router";
import { AppStorePage } from "@/components/app-store-page";
import { CatalogGridSkeleton } from "@/components/catalog-grid-skeleton";
import { PageShell } from "@/components/kumo/page-shell";
import { OsRouteError } from "@/components/os-route-boundaries";
import { catalogSearchSchema } from "@/lib/catalog-route-search";
import { prefetchCatalogRoute } from "@/lib/os-route-loaders";

export const Route = createFileRoute("/_session/_tenant/explore/apps")({
	validateSearch: catalogSearchSchema,
	loaderDeps: ({ search }) => search,
	loader: ({ context, deps, cause }) =>
		cause === "stay"
			? undefined
			: prefetchCatalogRoute(context.queryClient, deps),
	component: ExploreAppsRoute,
	pendingComponent: ExploreAppsPending,
	errorComponent: OsRouteError,
});

function ExploreAppsPending() {
	return (
		<PageShell width="lg" divided aria-busy isPending>
			<CatalogGridSkeleton />
		</PageShell>
	);
}

function ExploreAppsRoute() {
	const search = Route.useSearch();
	const navigate = Route.useNavigate();
	return (
		<AppStorePage
			search={search}
			updateSearch={(patch) =>
				void navigate({
					search: (previous) => ({ ...previous, ...patch }),
					replace: "search" in patch,
					resetScroll: false,
				})
			}
		/>
	);
}
