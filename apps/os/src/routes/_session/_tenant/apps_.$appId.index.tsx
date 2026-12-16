import { createFileRoute } from "@tanstack/react-router";
import { AppOverviewRoute } from "@/components/app-gateway-overview";

export const Route = createFileRoute("/_session/_tenant/apps_/$appId/")({
	loader: ({ context, params }) =>
		import("@/lib/app-route-loaders").then(({ prefetchAppOverviewRoute }) =>
			prefetchAppOverviewRoute(context.queryClient, params.appId),
		),
	component: AppOverviewRoute,
});
