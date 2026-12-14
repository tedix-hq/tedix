import { createFileRoute } from "@tanstack/react-router";
import { STALLED_AFTER_HOURS } from "@/components/work-in-progress";
import { WorkPage } from "@/components/work-page";
import {
	firstDecisionPageOptions,
	workMapQueryOptions,
} from "@/lib/query-options/work-operations";
import { workAppsQueryOptions } from "@/lib/query-options/workspace-apps";
import { workHomeSearch } from "@/lib/work-home-search";

export const Route = createFileRoute("/_session/_tenant/work/")({
	validateSearch: workHomeSearch,
	// Both the default tab and the header count read these; start them now.
	loader: ({ context }) => {
		void context.queryClient.prefetchQuery(workAppsQueryOptions());
		void context.queryClient.prefetchQuery(firstDecisionPageOptions());
		void context.queryClient.prefetchQuery(
			workMapQueryOptions(STALLED_AFTER_HOURS),
		);
	},
	component: WorkIndex,
});

function WorkIndex() {
	const navigate = Route.useNavigate();
	return (
		<WorkPage
			search={Route.useSearch()}
			navigate={(search) => void navigate({ search, replace: true })}
		/>
	);
}
