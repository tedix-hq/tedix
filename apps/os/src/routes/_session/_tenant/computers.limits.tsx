import { createFileRoute } from "@tanstack/react-router";
import { ComputerLimitsPage } from "@/components/computer-limits-page";
import { prefetchComputerLimitsRoute } from "@/lib/os-route-loaders";
import { computerLimitsSearch } from "@/lib/work-route-search";
import { ListPending } from "@/routes/-pending";

export const Route = createFileRoute("/_session/_tenant/computers/limits")({
	validateSearch: computerLimitsSearch,
	loader: ({ context }) => prefetchComputerLimitsRoute(context.queryClient),
	component: ComputerLimitsRoute,
	pendingComponent: ListPending,
});

function ComputerLimitsRoute() {
	const search = Route.useSearch();
	return (
		<ComputerLimitsPage
			resourceKey={search.resourceKey}
			fullOnly={search.full === true}
		/>
	);
}
