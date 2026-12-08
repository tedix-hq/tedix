import { createFileRoute, notFound, redirect } from "@tanstack/react-router";
import { OsRouteNotFound } from "@/components/os-route-boundaries";
import { legacyWorkSearch } from "@/shared/work-redirects";

export const Route = createFileRoute("/_session/_tenant/$")({
	beforeLoad: ({ location }) => {
		const search = legacyWorkSearch(
			location.pathname,
			new URLSearchParams(location.searchStr).get("disposition"),
		);
		if (search) throw redirect({ to: "/work", search, replace: true });
		throw notFound({ routeId: Route.id });
	},
	notFoundComponent: OsRouteNotFound,
});
