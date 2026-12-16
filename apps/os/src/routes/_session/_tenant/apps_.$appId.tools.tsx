import { createFileRoute } from "@tanstack/react-router";
import { AppToolsPage } from "@/components/app-tools-page";

export const Route = createFileRoute("/_session/_tenant/apps_/$appId/tools")({
	loader: ({ context, params }) =>
		import("@/lib/app-route-loaders").then(({ prefetchAppToolsRoute }) =>
			prefetchAppToolsRoute(context.queryClient, params.appId),
		),
	component: AppToolsPage,
});
