import { createFileRoute } from "@tanstack/react-router";
import { WorkItemPage } from "@/components/work-item-page";
import { WorkItemPending } from "@/components/work-item-pending";
import { workItemSearch } from "@/lib/work-route-search";

export const Route = createFileRoute(
	"/_session/_tenant/work/items/$workItemId",
)({
	validateSearch: workItemSearch,
	component: WorkItemRoute,
	pendingComponent: WorkItemPending,
});
function WorkItemRoute() {
	const { attempt, comment, file, news, tab } = Route.useSearch();
	const navigate = Route.useNavigate();
	const { workItemId } = Route.useParams();
	return (
		<WorkItemPage
			key={workItemId}
			itemId={workItemId}
			focusAttemptId={attempt}
			focusCommentId={comment}
			focusNewsId={news}
			onClearCommentFocus={() =>
				void navigate({
					search: (current) => ({ ...current, comment: undefined }),
					replace: true,
				})
			}
			focusFilePath={file}
			tab={tab}
			onTabChange={(next) =>
				void navigate({
					search: (current) => ({
						...current,
						tab: next === "overview" ? undefined : next,
					}),
					replace: true,
				})
			}
		/>
	);
}
