import { createFileRoute } from "@tanstack/react-router";
import { WorkCasePage } from "@/components/work-case-detail";
import { WorkCasePending } from "@/components/work-route-pending";
import { workCaseSearch } from "@/lib/work-route-search";

export const Route = createFileRoute("/_session/_tenant/work/cases/$caseId")({
	validateSearch: workCaseSearch,
	component: WorkCaseRoute,
	pendingComponent: WorkCasePending,
});

function WorkCaseRoute() {
	const { tab } = Route.useSearch();
	const navigate = Route.useNavigate();
	return (
		<WorkCasePage
			caseId={Route.useParams().caseId}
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
