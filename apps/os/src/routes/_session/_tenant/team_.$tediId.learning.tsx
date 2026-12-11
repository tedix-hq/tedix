import { createFileRoute } from "@tanstack/react-router";
import { HarnessHistory } from "@/components/harness-history";
import { LearningEvidence } from "@/components/learning-evidence";
import { LearningImprovements } from "@/components/learning-improvements";
import {
	SKILL_WORKSHOP_ENTRY,
	WorkspaceAppRenderer,
} from "@/components/workspace-app-renderer";
import { prefetchTediLearningRoute } from "@/lib/os-route-loaders";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

export const Route = createFileRoute(
	"/_session/_tenant/team_/$tediId/learning",
)({
	loader: ({ context, params }) =>
		prefetchTediLearningRoute(context.queryClient, params.tediId),
	component: LearningRoute,
});

function LearningRoute() {
	const { tediId } = Route.useParams();
	const organizationId = useOsOperationalContext().data?.organization.id;
	return (
		<>
			{organizationId ? (
				<WorkspaceAppRenderer
					manifest={{
						entry: SKILL_WORKSHOP_ENTRY,
						capabilities: [],
						config: { organizationId, tediId },
					}}
				/>
			) : null}
			<LearningEvidence tediId={tediId} />
			<LearningImprovements tediId={tediId} />
			<HarnessHistory tediId={tediId} />
		</>
	);
}
