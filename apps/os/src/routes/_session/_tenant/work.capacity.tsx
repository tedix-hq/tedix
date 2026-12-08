import { createFileRoute } from "@tanstack/react-router";
import { WorkCapacityPage } from "@/components/work-capacity-page";
import { WorkRunnersPage } from "@/components/work-runners-page";
import { workCapacitySearch } from "@/lib/work-route-search";
import { prefetchWorkCapacityRoute } from "@/lib/os-route-loaders";
import { ListPending } from "@/routes/-pending";

export const Route = createFileRoute("/_session/_tenant/work/capacity")({
	validateSearch: workCapacitySearch,
	loaderDeps: ({ search }) => ({ view: search.view }),
	loader: ({ context, deps }) =>
		prefetchWorkCapacityRoute(context.queryClient, deps.view),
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
			view={search.view ?? "resources"}
			exhaustedOnly={search.exhausted}
		/>
	);
}
