import { createFileRoute } from "@tanstack/react-router";
import { WorkCapacityPage } from "@/components/work-capacity-page";
import { WorkRunnersPage } from "@/components/work-runners-page";
import { workCapacitySearch } from "@/lib/work-route-search";
import { prefetchWorkCapacityRoute } from "@/lib/os-route-loaders";
import { ListPending } from "@/routes/-pending";

export const Route = createFileRoute("/_session/_tenant/work/capacity")({
	loader: ({ context }) => prefetchWorkCapacityRoute(context.queryClient),
	validateSearch: workCapacitySearch,
	component: WorkCapacityRoute,
	pendingComponent: ListPending,
});

function WorkCapacityRoute() {
	const search = Route.useSearch();
	if (search.view === "runners") {
		return <WorkRunnersPage />;
	}
	return (
		<WorkCapacityPage
			resourceKey={search.resourceKey}
			saturatedOnly={search.saturated}
			view={search.view}
			exhaustedOnly={search.exhausted}
		/>
	);
}
