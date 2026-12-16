import { createFileRoute } from "@tanstack/react-router";
import { AppSettingsPage } from "@/components/app-settings-page";

export const Route = createFileRoute("/_session/_tenant/apps_/$appId/settings")(
	{
		loader: ({ context, params }) =>
			import("@/lib/app-route-loaders").then(({ prefetchAppSettingsRoute }) =>
				prefetchAppSettingsRoute(context.queryClient, params.appId),
			),
		component: AppSettingsPage,
	},
);
