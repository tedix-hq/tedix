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
	return <WorkProjectGoalsPage projectId={Route.useParams().projectId} />;
}
