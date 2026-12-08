import { createFileRoute, Navigate, notFound } from "@tanstack/react-router";
import { LoadingArea } from "@/components/loading-area";
import { OsRouteNotFound } from "@/components/os-route-boundaries";
import { useWorkApps } from "@/lib/use-work-apps";
import { selectedWorkApp } from "@/lib/work-home-search";

export const Route = createFileRoute("/_session/_tenant/$")({
	beforeLoad: ({ location }) => {
		if (location.pathname.replace(/\/$/, "") !== "/office")
			throw notFound({ routeId: Route.id });
	},
	component: OfficeAlias,
	notFoundComponent: OsRouteNotFound,
});

function OfficeAlias() {
	const { apps, pending } = useWorkApps();
	if (pending) return <LoadingArea />;
	return selectedWorkApp(apps, "office") ? (
		<Navigate to="/work" search={{ app: "office" }} replace />
	) : (
		<OsRouteNotFound />
	);
}
