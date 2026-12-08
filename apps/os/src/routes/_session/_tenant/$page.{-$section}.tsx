import { createFileRoute, notFound } from "@tanstack/react-router";
import { OsRouteNotFound } from "@/components/os-route-boundaries";
import { SidebarApp, sidebarPageAt } from "@/components/sidebar-app";
import { prefetchSidebarAppRoute } from "@/lib/os-route-loaders";
import { sidebarAppSearch } from "@/lib/work-route-search";
import { ListPending } from "@/routes/-pending";

/**
 * A sidebar page such as /computers, /computers/limits or /usage. It hosts
 * whatever app the organization placed on that page, or the built-in one;
 * any other address is not found.
 */
export const Route = createFileRoute("/_session/_tenant/$page/{-$section}")({
	beforeLoad: ({ params }) => {
		if (!sidebarPageAt(params.page, params.section)) throw notFound();
	},
	validateSearch: sidebarAppSearch,
	loaderDeps: ({ search }) => search,
	loader: ({ context, params, deps }) => {
		const page = sidebarPageAt(params.page, params.section);
		if (!page) throw notFound();
		return prefetchSidebarAppRoute(context.queryClient, {
			page,
			section: params.section,
			fullOnly: deps.full === true,
			resourceKey: deps.resourceKey,
		});
	},
	component: SidebarAppRoute,
	pendingComponent: ListPending,
	notFoundComponent: OsRouteNotFound,
});

function SidebarAppRoute() {
	const params = Route.useParams();
	const search = Route.useSearch();
	const navigate = Route.useNavigate();
	const page = sidebarPageAt(params.page, params.section);
	if (!page) return <OsRouteNotFound />;
	return (
		<SidebarApp
			page={page}
			section={params.section}
			search={search}
			onNavigate={(section, next) =>
				void navigate({
					params: { page: params.page, section },
					search: next,
				})
			}
		/>
	);
}
