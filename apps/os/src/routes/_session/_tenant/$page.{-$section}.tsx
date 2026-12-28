import { createFileRoute, notFound, redirect } from "@tanstack/react-router";
import { OsRouteNotFound } from "@/components/os-route-boundaries";
import { SidebarApp } from "@/components/sidebar-app";
import { memorySearchSchema } from "@/lib/memory-browser";
import { prefetchSidebarAppRoute } from "@/lib/os-route-loaders";
import { sidebarPageAt } from "@/lib/sidebar-pages";
import { sidebarAppSearch } from "@/lib/work-route-search";
import { ListPending } from "@/routes/-pending";

/**
 * A sidebar page such as /computers, /computers/limits or /usage. It hosts
 * whatever app the organization placed on that page, or the built-in one;
 * any other address is not found.
 */
export const Route = createFileRoute("/_session/_tenant/$page/{-$section}")({
	beforeLoad: ({ params, location }) => {
		if (sidebarPageAt(params.page, params.section)) return;
		if (params.page === "memory" && !params.section) {
			throw redirect({
				to: "/brain",
				search: memorySearchSchema.parse(location.search),
				replace: true,
			});
		}
		throw notFound();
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
			onNavigate={(section, next, replace) =>
				void navigate({
					params: { page: params.page, section },
					search: next,
					replace,
				})
			}
		/>
	);
}
