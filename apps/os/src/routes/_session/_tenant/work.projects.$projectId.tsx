import { createFileRoute } from "@tanstack/react-router";
import {
	WorkProjectGoalsPage,
	WorkProjectPending,
} from "@/components/work-project-goals-page";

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
