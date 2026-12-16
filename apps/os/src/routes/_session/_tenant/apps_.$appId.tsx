import { createFileRoute } from "@tanstack/react-router";
import {
	AppDetailLayout,
	AppDetailNotFound,
	AppDetailPending,
	AppDetailRouteError,
} from "@/components/app-detail-layout";

export const Route = createFileRoute("/_session/_tenant/apps_/$appId")({
	loader: ({ context, params }) =>
		import("@/lib/app-route-loaders").then(({ prefetchAppDetailRoute }) =>
			prefetchAppDetailRoute(context.queryClient, params.appId),
		),
	component: AppDetailLayout,
	pendingComponent: AppDetailPending,
	notFoundComponent: AppDetailNotFound,
	errorComponent: AppDetailRouteError,
});
