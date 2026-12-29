import { createFileRoute } from "@tanstack/react-router";
import { AdminConnectionsPage } from "@/components/admin-connections-page";
import {
	connectionsAccountTarget,
	updateConnectionsSearch,
	validateAdminConnectionsSearch,
} from "@/lib/admin-connections-search";
import { prefetchAdminConnectionsRoute } from "@/lib/os-route-loaders";
import { ListPending } from "@/routes/-pending";
export const Route = createFileRoute("/_session/_tenant/account/connections")({
	validateSearch: validateAdminConnectionsSearch,
	loaderDeps: ({ search }) => connectionsAccountTarget(search),
	loader: ({ context, deps }) =>
		prefetchAdminConnectionsRoute(context.queryClient, "personal", deps),
	component: AccountConnectionsRoute,
	pendingComponent: ListPending,
});
function AccountConnectionsRoute() {
	const search = Route.useSearch();
	const navigate = Route.useNavigate();
	return (
		<AdminConnectionsPage
			scope="personal"
			search={search}
			onSearchChange={(next) =>
				void navigate({
					search: (previous) => updateConnectionsSearch(previous, next),
					replace: true,
					resetScroll: false,
				})
			}
		/>
	);
}
