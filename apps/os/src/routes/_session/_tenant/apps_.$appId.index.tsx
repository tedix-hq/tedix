import { useQuery } from "@tanstack/react-query";
import { createFileRoute, useParams } from "@tanstack/react-router";
import { AppOverviewPage } from "@/components/app-detail";
import { AppGatewayOverview } from "@/components/app-gateway-overview";
import { useIsOrganizationGateway } from "@/components/use-is-organization-gateway";
import { appDetailQueryOptions } from "@/lib/query-options/apps";

export const Route = createFileRoute("/_session/_tenant/apps_/$appId/")({
	loader: ({ context, params }) =>
		import("@/lib/app-route-loaders").then(({ prefetchAppOverviewRoute }) =>
			prefetchAppOverviewRoute(context.queryClient, params.appId),
		),
	component: AppOverviewRoute,
});

function AppOverviewRoute() {
	const params = useParams({ from: "/_session/_tenant/apps_/$appId" });
	const appId = params.appId ?? "";
	const detail = useQuery({
		...appDetailQueryOptions(appId),
		enabled: appId.length > 0,
	});
	const app = detail.data?.app ?? null;
	const isGateway = useIsOrganizationGateway(
		detail.data?.catalogMcp ? null : app,
	);
	if (!app || !isGateway) return <AppOverviewPage />;
	const tools = detail.data?.tools ?? [];
	return (
		<AppGatewayOverview
			app={app}
			tools={{
				enabled: tools.filter((tool) => tool.enabled !== false).length,
				total: tools.length,
			}}
		/>
	);
}
