import { createFileRoute } from "@tanstack/react-router";
import { TediDetailPage } from "@/components/tedi-detail";
import { OsRouteError } from "@/components/os-route-boundaries";
import { DetailPending } from "@/routes/-pending";

export const Route = createFileRoute("/_session/_tenant/team_/$tediId")({
	loader: ({ context, params, location }) =>
		import("@/lib/tedi-route-loaders").then(({ prefetchTediDetailRoute }) =>
			prefetchTediDetailRoute(context.queryClient, params.tediId, location),
		),
	component: TediDetailPage,
	pendingComponent: DetailPending,
	errorComponent: OsRouteError,
});
