import { createFileRoute } from "@tanstack/react-router";
import { HomeExecutionDetailPage } from "@/components/home-execution-detail-page";
import { HomeExecutionPending } from "@/components/home-execution-frame";

export const Route = createFileRoute(
	"/_session/_tenant/work/executions/$runId",
)({
	validateSearch: (search: Record<string, unknown>) => ({
		branch:
			typeof search.branch === "string" && search.branch.trim()
				? search.branch
				: undefined,
	}),
	loader: ({ context, params }) =>
		import("@/lib/workspace-route-loaders").then(
			({ prefetchHomeExecutionRoute }) =>
				prefetchHomeExecutionRoute(context.queryClient, params.runId),
		),
	component: HomeExecutionRoute,
	pendingComponent: HomeExecutionPending,
});

function HomeExecutionRoute() {
	const { runId } = Route.useParams();
	const { branch } = Route.useSearch();
	return <HomeExecutionDetailPage runId={runId} branchId={branch} />;
}
