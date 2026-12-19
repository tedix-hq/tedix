import { createFileRoute } from "@tanstack/react-router";
import { WorkspaceInspectionPage } from "@/components/workspace-inspection-page";
import { requireUuidRouteParam } from "@/lib/route-params";

export const Route = createFileRoute(
	"/_session/_tenant/admin/workspaces_/$workspaceId",
)({
	component: WorkspaceInspectionRoute,
});

function WorkspaceInspectionRoute() {
	const { workspaceId } = Route.useParams();
	return (
		<WorkspaceInspectionPage workspaceId={requireUuidRouteParam(workspaceId)} />
	);
}
