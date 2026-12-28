import { createFileRoute } from "@tanstack/react-router";
import { WorkInteractionPage } from "@/components/work-interaction-page";
import { WorkInteractionPending } from "@/components/work-route-pending";

export const Route = createFileRoute(
	"/_session/_tenant/work/interactions/$requestId",
)({
	component: WorkInteractionRoute,
	pendingComponent: WorkInteractionPending,
});

function WorkInteractionRoute() {
	return <WorkInteractionPage requestId={Route.useParams().requestId} />;
}
