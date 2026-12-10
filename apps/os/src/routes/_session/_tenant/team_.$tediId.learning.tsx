import { createFileRoute } from "@tanstack/react-router";
import { HarnessHistory } from "@/components/harness-history";
import { LearningEvidence } from "@/components/learning-evidence";
import { LearningImprovements } from "@/components/learning-improvements";
import { prefetchTediLearningRoute } from "@/lib/os-route-loaders";

export const Route = createFileRoute(
	"/_session/_tenant/team_/$tediId/learning",
)({
	loader: ({ context, params }) =>
		prefetchTediLearningRoute(context.queryClient, params.tediId),
	component: LearningRoute,
});

function LearningRoute() {
	const { tediId } = Route.useParams();
	return (
		<>
			<LearningEvidence tediId={tediId} />
			<LearningImprovements tediId={tediId} />
			<HarnessHistory tediId={tediId} />
		</>
	);
}
