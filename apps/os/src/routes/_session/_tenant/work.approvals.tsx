import { createFileRoute } from "@tanstack/react-router";
import { WorkApprovalsPage } from "@/components/work-approvals-page";
import { prefetchWorkApprovalsRoute } from "@/lib/os-route-loaders";
import { workApprovalsSearch } from "@/lib/work-route-search";
import { ListPending } from "@/routes/-pending";

export const Route = createFileRoute("/_session/_tenant/work/approvals")({
	validateSearch: workApprovalsSearch,
	loader: ({ context }) => prefetchWorkApprovalsRoute(context.queryClient),
	component: WorkApprovalsRoute,
	pendingComponent: ListPending,
});

function WorkApprovalsRoute() {
	const { proposal, approval } = Route.useSearch();
	return (
		<WorkApprovalsPage focusProposalId={proposal} focusApprovalId={approval} />
	);
}
