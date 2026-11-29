import { createFileRoute } from "@tanstack/react-router";
import { WorkItemPage } from "@/components/work-factory-pages";
import { workItemSearch } from "@/lib/work-route-search";
import { ListPending } from "@/routes/-pending";

export const Route = createFileRoute(
	"/_session/_tenant/work/items/$workItemId",
)({
	validateSearch: workItemSearch,
	component: WorkItemRoute,
	pendingComponent: ListPending,
});
function WorkItemRoute() {
	const { attempt, file } = Route.useSearch();
	return (
		<WorkItemPage
			itemId={Route.useParams().workItemId}
			focusAttemptId={attempt}
			focusFilePath={file}
		/>
	);
}
