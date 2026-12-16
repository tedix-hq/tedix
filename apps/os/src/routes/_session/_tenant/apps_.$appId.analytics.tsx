import { createFileRoute } from "@tanstack/react-router";
import { AppAnalyticsPage } from "@/components/app-analytics-page";

export const Route = createFileRoute(
	"/_session/_tenant/apps_/$appId/analytics",
)({
	loader: ({ context, params }) =>
		import("@/lib/app-route-loaders").then(({ prefetchAppAnalyticsRoute }) =>
			prefetchAppAnalyticsRoute(context.queryClient, params.appId),
		),
	component: AppAnalyticsPage,
});
