import { createFileRoute } from "@tanstack/react-router";
import { Page } from "@/components/kumo/page";
import { SidebarApp } from "@/components/sidebar-app";
import { prefetchUsageRoute } from "@/lib/os-route-loaders";
import { DetailPending } from "@/routes/-pending";

/** The Usage sidebar page: the organization's Usage app, or the built-in one. */
export const Route = createFileRoute("/_session/_tenant/usage")({
	loader: ({ context }) => prefetchUsageRoute(context.queryClient),
	component: UsageRoute,
	pendingComponent: DetailPending,
});

function UsageRoute() {
	return (
		<Page width="xl">
			<SidebarApp page="usage" />
		</Page>
	);
}
