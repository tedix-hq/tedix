import { createFileRoute } from "@tanstack/react-router";
import { WorkProjectGoalsPage } from "@/components/work-project-goals-page";
import { WorkProjectPending } from "@/components/work-route-pending";

export const Route = createFileRoute(
	"/_session/_tenant/work/projects/$projectId",
)({
	component: WorkProjectRoute,
	pendingComponent: WorkProjectPending,
});
function WorkProjectRoute() {
	const { projectId } = Route.useParams();
	return <WorkProjectGoalsPage key={projectId} projectId={projectId} />;
}
