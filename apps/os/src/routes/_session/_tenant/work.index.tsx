import { createFileRoute } from "@tanstack/react-router";
import { WorkPage } from "@/components/work-page";
import {
	firstDecisionPageOptions,
	recentlyFinishedQueryOptions,
	progressMapQueryOptions,
} from "@/lib/query-options/work-operations";
import { operationalContextQueryOptions } from "@/lib/query-options/admin";
import { workTriageQueryOptions } from "@/lib/query-options/work";
import { workAppsQueryOptions } from "@/lib/query-options/workspace-apps";
import { runningWorkQueryOptions } from "@/lib/running-work";
import { workHomeSearch } from "@/lib/work-home-search";

export const Route = createFileRoute("/_session/_tenant/work/")({
	validateSearch: workHomeSearch,
	loaderDeps: ({ search: { tab, project, group, q, show } }) => ({
		tab,
		project,
		group,
		q,
		show,
	}),
	loader: ({ context, deps }) => {
		if (!deps.tab || deps.tab === "overview")
			void context.queryClient.prefetchQuery(
				recentlyFinishedQueryOptions(deps),
			);
		void context.queryClient.prefetchQuery(
			runningWorkQueryOptions(deps.project),
		);
		void context.queryClient.prefetchQuery(workAppsQueryOptions());
		void context.queryClient.prefetchQuery(firstDecisionPageOptions());
		void context.queryClient.prefetchQuery(progressMapQueryOptions(deps));
		// The Needs you count waits for the proposals only an owner or admin sees.
		const role = context.queryClient.getQueryData(
			operationalContextQueryOptions().queryKey,
		)?.authority.role;
		if (
			(role === "owner" || role === "admin") &&
			!deps.project &&
			!deps.group &&
			!deps.q
		)
			void context.queryClient.prefetchQuery(workTriageQueryOptions());
	},
	component: WorkIndex,
});

function WorkIndex() {
	const navigate = Route.useNavigate();
	const search = Route.useSearch();
	return (
		<WorkPage
			search={search}
			navigate={(next) =>
				void navigate({
					search: next,
					replace:
						next.tab !== "planned" ||
						search.tab !== "planned" ||
						(next.readiness === search.readiness &&
							next.waitingFor === search.waitingFor),
				})
			}
		/>
	);
}
