import { createFileRoute } from "@tanstack/react-router";
import { AppContentPage } from "@/components/app-content-page";

export const Route = createFileRoute("/_session/_tenant/apps_/$appId/content")({
	loader: ({ context, params }) =>
		import("@/lib/app-route-loaders").then(({ prefetchAppContentRoute }) =>
			prefetchAppContentRoute(context.queryClient, params.appId),
		),
	component: AppContentPage,
});
